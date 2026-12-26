import { isDeepStrictEqual } from 'node:util';
import { HttpError } from './util.mjs';
import { adminCancellationTransition, installCancellationAwareGuard, openAdminCancellationLedger } from './admin-task-cancellation.mjs';

const conflict = () => {
  throw new HttpError(409, 'Запуск уже зарезервирован или не подтверждён');
};
const uuid = (x) => typeof x === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x);

// Проверка внутри транзакции записи, включая соединения, открытые до включения режима.
export function openOrdinaryLaunch(db, enabled) {
  if (enabled)
    db.exec(`
 create table if not exists ordinary_launch(
 task_id integer not null, claim text primary key, principal text not null,
 invocation text not null unique, receipt text not null,
 consumed integer not null default 0, closed text);
 create unique index if not exists ordinary_launch_active on ordinary_launch(task_id) where closed is null;
 `);
  const exists = db.prepare("select 1 from sqlite_master where type='table' and name='ordinary_launch'");
  // Постоянные триггеры видны и уже открытым соединениям старого Pack.
  // Старт меняет карточку до enroll, завершение закрывает резерв до setStatus
  // внутри той же транзакции. Чтение, отчёты и чек-лист остаются доступны.
  if (enabled || exists.get()) {
    openAdminCancellationLedger(db);
    installCancellationAwareGuard(db, 'ordinary_launch_guard_owner', `create trigger ordinary_launch_guard_owner
      before update of id, status, assignee, branch, project, queue_generation, claim_id on tasks
      when exists(select 1 from ordinary_launch where task_id=old.id and closed is null)
        and not ${adminCancellationTransition}
      begin select raise(abort,'OCW_ACTIVE_LAUNCH'); end`);
    db.exec(`create trigger if not exists ordinary_launch_guard_delete before delete on tasks
      when exists(select 1 from ordinary_launch where task_id=old.id and closed is null)
      begin select raise(abort,'OCW_ACTIVE_LAUNCH'); end`);
  }
  function active(id) {
    if (!exists.get()) return null;
    return db.prepare('select * from ordinary_launch where task_id=? and closed is null').get(id);
  }
  return {
    assigned(start, snapshot, terminal = false) {
      const slots = snapshot?.currentByExecutor;
      const slot = slots?.freellmapi;
      const other = (x) => x?.devId === start.devId || x?.queueId === start.queueId;
      const providers = snapshot?.activeByProvider ?? {};
      const instances = snapshot?.instances ?? [];
      const fields = {
        project: start.project,
        generation: start.generation,
        queueGeneration: start.generation,
        trackerRev: start.committedRev - 1,
        baseRev: start.committedRev - 1,
        executorId: 'freellmapi',
        provider: 'freellmapi',
        slot: 1,
        status: 'running',
        attemptNumber: start.attempt,
        attempts: start.attempt,
        profileId: 'ordinary-local-code-v1',
        executionProfileId: 'ordinary-local-code-v1',
      };
      const consistent = (x) =>
        Object.entries(fields).every(([key, value]) => !Object.hasOwn(x, key) || x[key] === value) &&
        !Object.hasOwn(x, 'claimIdentity') &&
        !Object.hasOwn(x, 'invocation');
      const same = (x) =>
        x?.devId === start.devId &&
        x.queueId === start.queueId &&
        consistent(x) &&
        (!Object.hasOwn(x, 'attempt') || (x.attempt?.number === start.attempt && consistent(x.attempt)));

      const exact = (x) =>
        same(x) &&
        x.project === start.project &&
        x.queueGeneration === start.generation &&
        x.trackerRev === start.committedRev - 1 &&
        x.executorId === 'freellmapi' &&
        x.executionProfileId === 'ordinary-local-code-v1' &&
        x.attempt?.number === start.attempt;
      if (
        !slots ||
        !Object.hasOwn(slots, 'main') ||
        !Object.hasOwn(slots, 'freellmapi') ||
        Object.keys(slots).length >= 40 ||
        Object.keys(providers).length >= 40 ||
        !Array.isArray(instances) ||
        instances.length >= 100 ||
        !Array.isArray(snapshot.waiting) ||
        snapshot.waiting.length >= 100 ||
        snapshot.waiting.some(other) ||
        (!terminal && !exact(slot)) ||
        Object.entries(slots).some(([id, x]) => (terminal || id !== 'freellmapi') && other(x)) ||
        (other(snapshot.current) && (terminal || !exact(snapshot.current))) ||
        Object.entries(providers).some(
          ([id, x]) => other(x) && (terminal || id !== 'freellmapi' || !same(x) || x.attempt?.number !== start.attempt),
        ) ||
        instances.some(
          (x) =>
            other(x?.current) &&
            (terminal ||
              x.id !== 'freellmapi' ||
              !same(x.current) ||
              Object.keys(x.current).sort().join(',') !== 'devId,queueId'),
        )
      )
        conflict();
    },
    available(id) {
      if (active(id)) conflict();
    },
    enroll(start, principal, invocation) {
      if (
        !enabled ||
        !uuid(invocation) ||
        db.prepare('select 1 from ordinary_launch where invocation=? or claim=?').get(invocation, start.claimIdentity)
      )
        conflict();
      db.prepare('insert into ordinary_launch(task_id,claim,principal,invocation,receipt) values(?,?,?,?,?)').run(
        start.devId,
        start.claimIdentity,
        principal,
        invocation,
        JSON.stringify(start),
      );
    },
    consume(start, principal, invocation) {
      const row = active(start.devId);
      if (
        !enabled ||
        !row ||
        row.principal !== principal ||
        row.invocation !== invocation ||
        !isDeepStrictEqual(JSON.parse(row.receipt), start) ||
        row.consumed
      )
        conflict();
      const result = db
        .prepare(
          `update ordinary_launch set consumed=? where claim=? and consumed=0 and closed is null
       and exists(select 1 from worker_reconcile_control where task_id=? and start_identity=? and revoked_at is null and completion_id is null)`,
        )
        .run(Date.now(), row.claim, start.devId, row.claim);
      if (result.changes !== 1) conflict();
      return { claimIdentity: row.claim, invocation };
    },
    commit(binding, proof) {
      const row = active(binding.start.devId);
      if (!row) {
        if (enabled) conflict();
        return;
      }
      if (
        !enabled ||
        !row.consumed ||
        row.principal !== binding.principal ||
        row.invocation !== proof?.invocation ||
        !Number.isSafeInteger(proof?.earliestStatement) ||
        proof.earliestStatement < row.consumed ||
        !isDeepStrictEqual(JSON.parse(row.receipt), binding.start)
      )
        conflict();
      // Откат статуса или квитанции откатит и освобождение.
      db.prepare("update ordinary_launch set closed='committed' where claim=?").run(row.claim);
    },
    // История конкретной попытки нужна и после смены назначения. Старое соединение
    // v2 также обязано заметить запись v3, появившуюся после открытия базы.
    revocation(control, matches, first) {
      const { task_id: id, start_identity: claimIdentity, principal } = control;
      const unknown = { state: 'unknown', terminal: 'revoked', launch: { state: 'unknown' } };
      // В смешанной базе отсутствие записи не доказывает, что разрешение не выдавалось.
      if (!exists.get()) return enabled ? unknown : { state: 'revoked' };
      const row = db.prepare('select * from ordinary_launch where claim=?').get(claimIdentity);
      if (
        !row ||
        row.task_id !== id ||
        row.principal !== principal ||
        !uuid(row.invocation) ||
        !Number.isSafeInteger(row.consumed) ||
        row.consumed < 0
      )
        return unknown;
      let start;
      try {
        start = JSON.parse(row.receipt);
      } catch {
        return unknown;
      }
      if (start?.devId !== id || start.claimIdentity !== claimIdentity || !matches(start)) return unknown;
      const outcome = (state, launchState) => ({
        state,
        terminal: 'revoked',
        launch: { state: launchState, claimIdentity, invocation: row.invocation },
      });
      if (row.consumed > 0) {
        if (row.closed === null) return outcome('stop-pending', 'consumed');
        if (row.closed === 'stopped') return outcome('stopped', 'stopped');
        return unknown;
      }
      if (first && row.closed === null) {
        const closed = db
          .prepare("update ordinary_launch set closed='unused' where claim=? and consumed=0 and closed is null")
          .run(claimIdentity);
        if (closed.changes !== 1) conflict();
      } else if (first || row.closed !== 'unused') return unknown;
      return outcome('revoked', 'unused');
    },
  };
}
