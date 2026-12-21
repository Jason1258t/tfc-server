// Internal persistence stage for #1048. No HTTP registration or production authority.
import { createHash } from 'node:crypto';
import { HttpError } from './util.mjs';
import { isWorkerKey } from './dev-worker.mjs';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const HEX = /^[0-9a-f]{64}$/;
const SHAPE = ['attempt', 'baseRev', 'claimIdentity', 'completionId', 'fence', 'generation', 'queueId'];
const digest = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const pos = (x) => Number.isSafeInteger(x) && x > 0;
const uuid = (x) => typeof x === 'string' && UUID.test(x);
const workerPrincipal = (who) => who && isWorkerKey(who) && typeof who.id === 'string' && who.id.length > 0;
const conflict = () => new HttpError(409, 'Доказательство завершения или состояние карточки изменилось');
const missing = () => new HttpError(404, 'Квитанция сверки не найдена');

const SCHEMA = `
create table if not exists worker_reconcile_receipt (
  principal text not null,
  completion_id text not null,
  payload_digest text not null,
  task_id integer not null,
  start_identity text not null,
  committed_rev integer not null,
  status text not null check(status in ('review','todo')),
  recorded_at integer not null,
  primary key (principal,completion_id),
  unique (task_id,start_identity)
)`;

export function openAttemptReconciliation({
  db,
  tx,
  checks,
  getTask,
  readStartReceipt,
  setStatus,
  getFreshSnapshot,
  verifyAuthority,
}) {
  // An explicit server-side authority implementation is required even in a fixture.
  // Never authorize via claim payload/display name, injected model output or presence of a worker key alone.
  if (typeof verifyAuthority !== 'function') return null;
  db.exec(SCHEMA);
  const getReceipt = db.prepare(
    'select * from worker_reconcile_receipt where principal=? and completion_id=?',
  );
  const getAttemptReceipt = db.prepare(
    'select completion_id from worker_reconcile_receipt where task_id=? and start_identity=?',
  );
  const putReceipt = db.prepare('insert into worker_reconcile_receipt values (?,?,?,?,?,?,?,?)');
  const lastNote = db.prepare('select id, kind from notes where task_id=? order by id desc limit 1');
  const lastReport = db.prepare(
    "select id, author, text from notes where task_id=? and kind='report' order by id desc limit 1",
  );
  const postClaimState = (t) => {
    const checklist = checks.view(t).checklist;
    const note = lastNote.get(t.id);
    const report = lastReport.get(t.id);
    return {
      fence: digest([
        t.id,
        t.status,
        t.project,
        t.assignee,
        t.branch,
        t.rev,
        checklist,
        note ?? null,
        report ?? null,
      ]),
      checklist,
      report,
    };
  };
  function current(id, who, claimIdentity) {
    // Includes current doing state, stable principal, generation, rev, assignee and no other TaskService lease.
    const { startReceipt } = readStartReceipt(id, claimIdentity, who);
    return { task: getTask(id), startReceipt };
  }
  function publicReceipt(row) {
    return {
      schema: 1,
      devId: row.task_id,
      completionId: row.completion_id,
      committedRev: row.committed_rev,
      status: row.status,
      recordedAt: row.recorded_at,
    };
  }
  function read(id, who, completionId) {
    if (!uuid(completionId) || !workerPrincipal(who)) throw missing();
    const row = getReceipt.get(who.id, completionId);
    if (!row || row.task_id !== id) throw missing();
    return publicReceipt(row);
  }
  function fence(id, who, claimIdentity) {
    return tx(() => {
      const { task } = current(id, who, claimIdentity);
      return postClaimState(task).fence;
    }, true);
  }
  function reconcile(id, who, b) {
    if (
      !pos(id) ||
      !workerPrincipal(who) ||
      !b ||
      typeof b !== 'object' ||
      Object.keys(b).sort().join(',') !== SHAPE.join(',') ||
      !pos(b.attempt) ||
      !pos(b.generation) ||
      !pos(b.baseRev) ||
      !uuid(b.claimIdentity) ||
      !uuid(b.completionId) ||
      !uuid(b.queueId) ||
      typeof b.fence !== 'string' ||
      !HEX.test(b.fence)
    )
      throw new HttpError(400, 'Не подтверждены поля сверки попытки');
    const payloadDigest = digest([id, ...SHAPE.map((k) => b[k])]);
    return tx(() => {
      const prior = getReceipt.get(who.id, b.completionId);
      if (prior) {
        if (prior.task_id !== id || prior.payload_digest !== payloadDigest) throw conflict();
        return publicReceipt(prior);
      }
      if (getAttemptReceipt.get(id, b.claimIdentity)) throw conflict();
      const { task, startReceipt } = current(id, who, b.claimIdentity);
      if (
        startReceipt.queueId !== b.queueId ||
        startReceipt.generation !== b.generation ||
        startReceipt.attempt !== b.attempt ||
        startReceipt.committedRev !== b.baseRev
      )
        throw conflict();
      // A fresh worker publication can veto the mutation, never authorize one.
      const snapshot = getFreshSnapshot(who, Date.now());
      const slots = snapshot?.currentByExecutor;
      const competes = (entry) => entry?.devId === id || entry?.queueId === b.queueId;
      if (
        !slots ||
        !Object.hasOwn(slots, 'main') ||
        !Object.hasOwn(slots, 'freellmapi') ||
        !Array.isArray(snapshot.waiting) ||
        [snapshot.current, ...Object.values(slots), ...snapshot.waiting].some(competes)
      )
        throw conflict();
      const state = postClaimState(task);
      if (b.fence !== state.fence) throw conflict();
      // This synchronous verifier is intentionally not wired in production. It must read
      // trusted persisted terminal evidence for this exact completion and confirm no newer/
      // parallel/retry attempt or uncertain side effects. It must not perform remote I/O.
      const proof = verifyAuthority(
        Object.freeze({
          principal: who.id,
          start: Object.freeze({ ...startReceipt }),
          completionId: b.completionId,
          fence: b.fence,
          reportId: state.report?.id ?? null,
        }),
      );
      if (!proof || proof.safeTerminal !== true || proof.noCompetingClaim !== true) throw conflict();
      let status;
      if (
        proof.kind === 'accepted' &&
        proof.deliverySatisfied === true &&
        state.report &&
        proof.reportId === state.report.id &&
        state.checklist.every((item) => item.done === true)
      )
        status = 'review';
      else if (proof.kind === 'releasable' && proof.safeToReturn === true) status = 'todo';
      else throw conflict();
      const now = Date.now();
      // setStatus uses the enclosing transaction and writes one status audit note.
      setStatus(task, status, startReceipt.holder, now, status === 'todo' ? { assignee: null } : {});
      putReceipt.run(
        who.id,
        b.completionId,
        payloadDigest,
        id,
        b.claimIdentity,
        getTask(id).rev,
        status,
        now,
      );
      return read(id, who, b.completionId);
    }, true);
  }
  return { fence, reconcile, read };
}
