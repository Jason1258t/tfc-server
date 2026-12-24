// Internal persistence stage for #1048. No HTTP registration or production authority.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HttpError } from './util.mjs';
import { isWorkerKey } from './dev-worker.mjs';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const HEX = /^[0-9a-f]{64}$/;
const SHAPE = ['attempt', 'baseRev', 'claimIdentity', 'completionId', 'fence', 'generation', 'queueId'];
const CLAIM = ['attempt', 'baseRev', 'claimIdentity', 'generation', 'queueId'];
const CONTROL_TTL_MS = 45_000;
const claimValues = (b) => CLAIM.map((k) => b[k]);
const digest = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
export const reconciliationIntentDigest = (id, b) => digest([id, ...SHAPE.map((k) => b[k])]);
export const reconciliationClaimDigest = (id, b, pairOwner) =>
  digest(pairOwner ? ['pair-v1', pairOwner, id, ...claimValues(b)] : [id, ...claimValues(b)]);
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

// Guard tombstones are retained for the exact accepted claim; never reset them on retry.
const CONTROL_SCHEMA = `
create table if not exists worker_reconcile_control (
  task_id integer not null,
  start_identity text not null,
  principal text not null,
  claim_digest text not null,
  completion_id text,
  intent_digest text,
  expires_at integer,
  revoked_at integer,
  primary key (task_id,start_identity)
)`;

function checked(id, who, b, full) {
  const shape = full ? SHAPE : CLAIM;
  if (
    !pos(id) ||
    !workerPrincipal(who) ||
    !b ||
    typeof b !== 'object' ||
    Object.keys(b).sort().join(',') !== shape.join(',') ||
    !pos(b.attempt) ||
    !pos(b.generation) ||
    !pos(b.baseRev) ||
    !uuid(b.claimIdentity) ||
    !uuid(b.queueId) ||
    (full && (!uuid(b.completionId) || typeof b.fence !== 'string' || !HEX.test(b.fence)))
  )
    throw new HttpError(400, 'Не подтверждены поля сверки попытки');
}

export function openAttemptReconciliation({
  db,
  tx,
  checks,
  getTask,
  readStartReceipt,
  setStatus,
  getFreshSnapshot,
  verifyAuthority,
  verifyRecoveredAuthority,
  verifyAdmissionExclusion,
  launchRevocation,
  pairOwner,
  orderedControl = false,
}) {
  // Старый контроллер не должен освободить резерв даже при совпадении его id.
  const claimDigest = (id, b) => reconciliationClaimDigest(id, b, pairOwner);
  // An explicit server-side authority implementation is required even in a fixture.
  // Never authorize via claim payload/display name, injected model output or presence of a worker key alone.
  if (typeof verifyAuthority !== 'function') return null;
  db.exec(SCHEMA);
  if (orderedControl) db.exec(CONTROL_SCHEMA);
  if (orderedControl && pairOwner && typeof verifyRecoveredAuthority==='function') db.exec(`create table if not exists ordinary_engineering_accepted_recovery(
    claim text primary key, completion text unique not null, task_id integer not null,
    revoked_at integer not null, scope text not null, operator_signature text not null,
    effect_signature text not null, recorded_at integer not null);
    create trigger if not exists ordinary_accepted_recovery_immutable_update before update on ordinary_engineering_accepted_recovery
      begin select raise(abort,'OCW_ACCEPTED_RECOVERY_IMMUTABLE'); end;
    create trigger if not exists ordinary_accepted_recovery_immutable_delete before delete on ordinary_engineering_accepted_recovery
      begin select raise(abort,'OCW_ACCEPTED_RECOVERY_IMMUTABLE'); end;`);
  const controlStored = db.prepare(
    "select 1 from sqlite_master where name='worker_reconcile_control' and type='table'",
  );
  const newControlReader = () =>
    db.prepare('select * from worker_reconcile_control where task_id=? and start_identity=?');
  let controlGet = controlStored.get() ? newControlReader() : null;
  const controlPut = controlGet && db.prepare('insert into worker_reconcile_control values (?,?,?,?,?,?,?,?)');
  const controlArm =
    controlGet &&
    db.prepare(
      'update worker_reconcile_control set completion_id=?,intent_digest=?,expires_at=? where task_id=? and start_identity=? and completion_id is null and revoked_at is null',
    );
  const controlRevoke =
    controlGet &&
    db.prepare(
      'update worker_reconcile_control set revoked_at=? where task_id=? and start_identity=? and revoked_at is null',
    );
  const getReceipt = db.prepare('select * from worker_reconcile_receipt where principal=? and completion_id=?');
  const getAttemptReceipt = db.prepare('select * from worker_reconcile_receipt where task_id=? and start_identity=?');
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
      fence: digest([t.id, t.status, t.project, t.assignee, t.branch, t.rev, checklist, note ?? null, report ?? null]),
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
      intentDigest: row.payload_digest,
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
  function matchCurrent(id, who, b) {
    const found = current(id, who, b.claimIdentity);
    const r = found.startReceipt;
    if (
      r.queueId !== b.queueId ||
      r.generation !== b.generation ||
      r.attempt !== b.attempt ||
      r.committedRev !== b.baseRev
    )
      throw conflict();
    return found;
  }
  function guard(id, who, b) {
    const row = controlGet.get(id, b.claimIdentity);
    if (row && (row.principal !== who.id || row.claim_digest !== claimDigest(id, b))) throw conflict();
    return row;
  }
  function controlView(row, firstRevoke = false) {
    const prior = getAttemptReceipt.get(row.task_id, row.start_identity);
    if (prior) return { state: 'committed', receipt: publicReceipt(prior) };
    if (row.revoked_at !== null)
      return launchRevocation(
        row,
        (start) => claimDigest(row.task_id, { ...start, baseRev: start.committedRev }) === row.claim_digest,
        firstRevoke,
      );
    if (row.completion_id === null) return { state: 'unarmed' };
    if (row.expires_at <= Date.now()) return { state: 'expired', completionId: row.completion_id };
    return { state: 'armed', completionId: row.completion_id, expiresAt: row.expires_at };
  }
  function enroll(id, who, start, controller = who.id) {
    // Caller owns the same active start transaction; rollback enrollment and start together.
    const b = { ...start, baseRev: start.committedRev };
    controlPut.run(id, b.claimIdentity, controller, claimDigest(id, b), null, null, null, null);
  }
  function arm(id, who, b) {
    checked(id, who, b, true);
    const payloadDigest = reconciliationIntentDigest(id, b);
    return tx(() => {
      const row = guard(id, who, b);
      if (!row) throw conflict();
      if (row.revoked_at !== null) return controlView(row);
      if (row.completion_id !== null) {
        if (row.intent_digest !== payloadDigest || row.completion_id !== b.completionId) throw conflict();
        return controlView(row); // Retry is readback, not a TTL refresh or a new arm.
      }
      // До consume отзыв должен оставаться доказуемым как неиспользованный допуск.
      if (
        pairOwner &&
        !db
          .prepare(
            'select 1 from ordinary_launch where task_id=? and claim=? and principal=? and consumed>0 and closed is null',
          )
          .get(id, b.claimIdentity, who.id)
      )
        throw conflict();
      const { task } = matchCurrent(id, who, b);
      if (postClaimState(task).fence !== b.fence || getAttemptReceipt.get(id, b.claimIdentity)) throw conflict();
      const expiresAt = Date.now() + CONTROL_TTL_MS;
      controlArm.run(b.completionId, payloadDigest, expiresAt, id, b.claimIdentity);
      return controlView(controlGet.get(id, b.claimIdentity));
    }, true);
  }
  function revoke(id, who, b) {
    checked(id, who, b, false);
    return tx(() => {
      const row = guard(id, who, b);
      const now = Date.now();
      if (!row) throw conflict();
      // If terminal won the transaction ordering, report that historical fact. A late stop
      // does not mutate an already committed transition or make the client report it revoked.
      if (getAttemptReceipt.get(id, b.claimIdentity) || row.revoked_at !== null) return controlView(row);
      controlRevoke.run(now, id, b.claimIdentity);
      return controlView(controlGet.get(id, b.claimIdentity), true);
    }, true);
  }
  function readControl(id, who, claimIdentity) {
    if (!pos(id) || !workerPrincipal(who) || !uuid(claimIdentity)) throw missing();
    return tx(() => {
      const row = controlGet.get(id, claimIdentity);
      if (!row || row.principal !== who.id) throw missing();
      return controlView(row);
    });
  }
  function requireGuard(id, who, b, payloadDigest) {
    // A v1 connection opened before another producer enabled the guard must still honor
    // an enrollment once the table appears. The check is inside the same immediate transaction.
    if (!controlGet && controlStored.get()) controlGet = newControlReader();
    if (!controlGet) return;
    const row = guard(id, who, b);
    // Now-disabled ordered composition is not a downgrade override for previously enrolled claims.
    if (!orderedControl && row) throw conflict();
    if (!orderedControl) return;
    if (
      !row ||
      row.revoked_at !== null ||
      row.expires_at <= Date.now() ||
      row.completion_id !== b.completionId ||
      row.intent_digest !== payloadDigest
    )
      throw conflict();
  }
  function reconcile(id, who, b) {
    checked(id, who, b, true);
    const payloadDigest = reconciliationIntentDigest(id, b);
    return tx(() => {
      const prior = getReceipt.get(who.id, b.completionId);
      if (prior) {
        if (prior.task_id !== id || prior.payload_digest !== payloadDigest) throw conflict();
        return publicReceipt(prior);
      }
      if (getAttemptReceipt.get(id, b.claimIdentity)) throw conflict();
      requireGuard(id, who, b, payloadDigest);
      const { task, startReceipt } = matchCurrent(id, who, b);
      // Адресный запуск не зависит от снимка Pack. Независимая блокировка очереди должна
      // сохраняться до конца транзакции. Сетевая проверка и пользовательский флаг недопустимы.
      const admission = db
        .prepare('select digest,state_version from task_admissions where task_id=? and identity=?')
        .get(id, b.claimIdentity);
      if (admission) {
        if (
          !orderedControl ||
          typeof verifyAdmissionExclusion !== 'function' ||
          verifyAdmissionExclusion(
            Object.freeze({
              principal: who.id,
              start: Object.freeze({ ...startReceipt }),
              completionId: b.completionId,
              fence: b.fence,
              admissionDigest: admission.digest,
              stateVersion: admission.state_version,
            }),
          ) !== true
        )
          throw conflict();
      } else {
        // A fresh worker publication can veto the mutation, never authorize one.
        const snapshot = getFreshSnapshot(who, Date.now(), { task, startReceipt });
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
      }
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
        checks.view(task).checklist.every((item) => item.done === true)
      )
        status = 'review';
      else if (proof.kind === 'releasable' && proof.safeToReturn === true) status = 'todo';
      else throw conflict();
      const now = Date.now();
      requireGuard(id, who, b, payloadDigest);
      // setStatus uses the enclosing transaction and writes one status audit note.
      setStatus(task, status, startReceipt.holder, now, status === 'todo' ? { assignee: null } : {});
      putReceipt.run(who.id, b.completionId, payloadDigest, id, b.claimIdentity, getTask(id).rev, status, now);
      return read(id, who, b.completionId);
    }, true);
  }
  function recoverAccepted(id,who,body) {
    if (!orderedControl || !pairOwner || typeof verifyRecoveredAuthority!=='function') throw missing();
    const {scope,operatorSignature,effectSignature,...b}=body??{};
    checked(id,who,b,true);
    const payloadDigest=reconciliationIntentDigest(id,b);
    return tx(()=>{
      const previous=getReceipt.get(who.id,b.completionId);
      const old=db.prepare('select * from ordinary_engineering_accepted_recovery where claim=?').get(b.claimIdentity);
      if (previous) {
        if (!old || previous.task_id!==id || previous.payload_digest!==payloadDigest ||
            !isDeepStrictEqual(JSON.parse(old.scope),scope) || old.operator_signature!==operatorSignature || old.effect_signature!==effectSignature)
          throw conflict();
        return publicReceipt(previous);
      }
      if (old || getAttemptReceipt.get(id,b.claimIdentity)) throw conflict();
      const control=guard(id,who,b);
      if (!control || !pos(control.revoked_at) || control.completion_id!==b.completionId || control.intent_digest!==payloadDigest) throw conflict();
      const {task,startReceipt}=matchCurrent(id,who,b);
      const state=postClaimState(task);
      if (state.fence!==b.fence || !state.report) throw conflict();
      const binding=Object.freeze({principal:who.id,start:Object.freeze({...startReceipt}),completionId:b.completionId,
        fence:b.fence,reportId:state.report.id});
      const admission=db.prepare('select digest,state_version from task_admissions where task_id=? and identity=?').get(id,b.claimIdentity);
      if (!admission || typeof verifyAdmissionExclusion!=='function') throw conflict();
      const fresh={scope,operatorSignature,effectSignature};
      // Validate fresh signatures and the original acceptance before contacting
      // independent physical custody. Final commit rechecks both under same tx.
      verifyRecoveredAuthority(binding,control,fresh,false);
      if (verifyAdmissionExclusion(Object.freeze({principal:who.id,start:Object.freeze({...startReceipt}),
          completionId:b.completionId,fence:b.fence,admissionDigest:admission.digest,stateVersion:admission.state_version}))!==true)
        throw conflict();
      const proof=verifyRecoveredAuthority(binding,control,fresh,true);
      if (proof?.kind!=='accepted' || proof.deliverySatisfied!==true || proof.reportId!==state.report.id ||
          !checks.view(task).checklist.every(x=>x.done===true)) throw conflict();
      const now=Date.now();
      if (scope.validUntil<=now) throw conflict();
      db.prepare('insert into ordinary_engineering_accepted_recovery values(?,?,?,?,?,?,?,?)').run(
        b.claimIdentity,b.completionId,id,control.revoked_at,JSON.stringify(scope),operatorSignature,effectSignature,now);
      setStatus(task,'review',startReceipt.holder,now);
      putReceipt.run(who.id,b.completionId,payloadDigest,id,b.claimIdentity,getTask(id).rev,'review',now);
      return read(id,who,b.completionId);
    },true);
  }
  // Только внутри внешней транзакции stop-evidence; исторический ACK не читает новую карточку.
  function stopBinding(id, who, binding, historical = false) {
    const start = binding?.start;
    const b = {
      claimIdentity: start?.claimIdentity,
      queueId: start?.queueId,
      generation: start?.generation,
      attempt: start?.attempt,
      baseRev: start?.committedRev,
      completionId: binding?.completionId,
      fence: binding?.fence,
    };
    checked(id, who, b, true);
    const row = guard(id, who, b);
    if (
      !row ||
      row.revoked_at === null ||
      binding.principal !== who.id ||
      start.devId !== id ||
      getAttemptReceipt.get(id, start.claimIdentity)
    )
      throw conflict();
    if (
      row.completion_id !== null &&
      (row.completion_id !== b.completionId || row.intent_digest !== reconciliationIntentDigest(id, b))
    )
      throw conflict();
    if (!historical) {
      const found = matchCurrent(id, who, b);
      const state = postClaimState(found.task);
      if (state.fence !== binding.fence || state.report?.id !== binding.reportId) throw conflict();
    }
    const report = db
      .prepare(
        `select 1 from notes n join ordinary_launch l on l.task_id=n.task_id
      where n.id=? and n.task_id=? and n.kind='report' and l.claim=? and l.principal=? and n.created_at>=l.consumed`,
      )
      .get(binding.reportId, id, start.claimIdentity, who.id);
    if (!report) throw conflict();
  }
  return {
    fence,
    reconcile,
    ...(orderedControl && pairOwner && typeof verifyRecoveredAuthority==='function' && {recoverAccepted}),
    read,
    ...(orderedControl && { orderedControl: { arm, revoke, read: readControl, enroll, stopBinding } }),
  };
}
