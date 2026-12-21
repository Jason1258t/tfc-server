import { isDeepStrictEqual } from 'node:util';
import { HttpError } from './util.mjs';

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
  function active(id) {
    if (!exists.get()) return null;
    return db.prepare('select * from ordinary_launch where task_id=? and closed is null').get(id);
  }
  return {
    assigned(start, snapshot) {
      const slots = snapshot?.currentByExecutor;
      const slot = slots?.freellmapi;
      const other = (x) => x?.devId === start.devId || x?.queueId === start.queueId;
      if (
        !slots ||
        !Object.hasOwn(slots, 'main') ||
        !Array.isArray(snapshot.waiting) ||
        snapshot.waiting.some(other) ||
        other(slots.main) ||
        slot?.devId !== start.devId ||
        slot.project !== start.project ||
        slot.queueId !== start.queueId ||
        slot.queueGeneration !== start.generation ||
        slot.trackerRev !== start.committedRev - 1 ||
        slot.executorId !== 'freellmapi' ||
        slot.executionProfileId !== 'ordinary-local-code-v1'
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
          `update ordinary_launch set consumed=1 where claim=? and consumed=0 and closed is null
       and exists(select 1 from worker_reconcile_control where task_id=? and start_identity=? and revoked_at is null and completion_id is null)`,
        )
        .run(row.claim, start.devId, row.claim);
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
        !isDeepStrictEqual(JSON.parse(row.receipt), binding.start)
      )
        conflict();
      // Откат статуса или квитанции откатит и освобождение.
      db.prepare("update ordinary_launch set closed='committed' where claim=?").run(row.claim);
    },
    revoke(id, claim) {
      if (active(id)?.claim === claim)
        db.prepare("update ordinary_launch set closed='unused' where claim=? and consumed=0").run(claim);
    },
  };
}
