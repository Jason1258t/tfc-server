import { createHash, createPublicKey } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HttpError } from './util.mjs';
import { canonicalReceiptJson } from './authority-consume-receipt.mjs';
import { admissionDigest } from './task-admission.mjs';
import { validateAuthorityRequest } from './verified-consume-receipt.mjs';

const deny = () => {
  throw new HttpError(409, 'Отсутствие запуска не закреплено');
};
const hash = (x) => createHash('sha256').update(x).digest('hex');
const exists = (db, name) => !!db.prepare("select 1 from sqlite_master where type='table' and name=?").get(name);
function empty(db, id, request, exactCurrent = false) {
  const { claimIdentity, invocation, queueId, attempt } = request;
  for (const [table, sql, args] of [
    ['task_admissions', 'select 1 from task_admissions where identity=?', [claimIdentity]],
    [
      'ordinary_launch',
      exactCurrent
        ? "select 1 from ordinary_launch where claim=? or invocation=? or (task_id=? and json_extract(receipt,'$.queueId')=? and json_extract(receipt,'$.attempt')=?)"
        : 'select 1 from ordinary_launch where claim=? or invocation=?',
      exactCurrent ? [claimIdentity, invocation, id, queueId, attempt] : [claimIdentity, invocation],
    ],
    [
      'worker_start_receipt',
      exactCurrent
        ? 'select 1 from worker_start_receipt where identity=? or (task_id=? and queue_id=? and attempt=?)'
        : 'select 1 from worker_start_receipt where identity=?',
      exactCurrent ? [claimIdentity, id, queueId, attempt] : [claimIdentity],
    ],
    ['worker_reconcile_control', 'select 1 from worker_reconcile_control where start_identity=?', [claimIdentity]],
    ['worker_reconcile_receipt', 'select 1 from worker_reconcile_receipt where start_identity=?', [claimIdentity]],
    ['ordinary_pair_receipt', 'select 1 from ordinary_pair_receipt where claim=?', [claimIdentity]],
    ['ordinary_evidence', 'select 1 from ordinary_evidence where claim=? or invocation=?', [claimIdentity, invocation]],
    [
      'ordinary_check_receipt',
      'select 1 from ordinary_check_receipt where claim=? or invocation=?',
      [claimIdentity, invocation],
    ],
    ['ordinary_operator_signature', 'select 1 from ordinary_operator_signature where claim=?', [claimIdentity]],
  ])
    if (!exists(db, table) || db.prepare(sql).get(...args)) deny();
}
export function openNoStartFence(db, { taskId, request, stateVersion, owner, controller, controllerKey }, tx, getTask) {
  if (
    request.profileId !== 'bounded-engineering-v1' ||
    !owner?.startsWith('pair:') ||
    controllerKey?.asymmetricKeyType !== 'ed25519'
  )
    deny();
  db.exec(`create table if not exists ordinary_no_start_fence (
 claim text primary key, invocation text unique not null, task_id integer not null,
 request text not null, state_version integer not null, owner text not null,
 controller text not null, controller_spki text not null, admission_digest text not null,
 recorded_at integer not null);
 create trigger if not exists ordinary_no_start_fence_no_update before update on ordinary_no_start_fence begin select raise(abort,'OCW_NO_START_FENCED'); end;
 create trigger if not exists ordinary_no_start_fence_no_delete before delete on ordinary_no_start_fence begin select raise(abort,'OCW_NO_START_FENCED'); end;
 create trigger if not exists ordinary_no_start_fence_admission before insert on task_admissions
 when exists(select 1 from ordinary_no_start_fence where claim=new.identity)
 begin select raise(abort,'OCW_NO_START_FENCED'); end;
 create trigger if not exists ordinary_no_start_fence_start before insert on worker_start_receipt
 when exists(select 1 from ordinary_no_start_fence where claim=new.identity)
 begin select raise(abort,'OCW_NO_START_FENCED'); end;
 create trigger if not exists ordinary_no_start_fence_start_update before update of identity on worker_start_receipt
 when exists(select 1 from ordinary_no_start_fence where claim=new.identity)
 begin select raise(abort,'OCW_NO_START_FENCED'); end;
 create trigger if not exists ordinary_no_start_fence_launch before insert on ordinary_launch
 when exists(select 1 from ordinary_no_start_fence where claim=new.claim or invocation=new.invocation)
 begin select raise(abort,'OCW_NO_START_FENCED'); end;`);
  const spki = controllerKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const digest = admissionDigest(taskId, request, { exclusive: true, pairOwner: owner });
  return (id, who, b) => {
    if (who?.via !== 'key' || who.role !== 'worker' || who.id !== controller)
      throw new HttpError(403, 'Нужен назначенный контроллер');
    if (
      Number(id) !== taskId ||
      !b ||
      Object.keys(b).sort().join(',') !== 'claimIdentity,invocation' ||
      b.claimIdentity !== request.claimIdentity ||
      b.invocation !== request.invocation
    )
      deny();
    return tx(() => {
      const previous = db
        .prepare('select * from ordinary_no_start_fence where claim=? or invocation=?')
        .all(b.claimIdentity, b.invocation);
      empty(db, taskId, request, !previous.length);
      if (previous.length) {
        const r = previous[0];
        if (
          previous.length !== 1 ||
          r.claim !== b.claimIdentity ||
          r.invocation !== b.invocation ||
          r.task_id !== taskId ||
          r.owner !== owner ||
          r.controller !== controller ||
          r.controller_spki !== spki ||
          r.state_version !== stateVersion ||
          r.admission_digest !== digest ||
          !isDeepStrictEqual(JSON.parse(r.request), request)
        )
          deny();
        return {
          state: 'never-admitted',
          claimIdentity: b.claimIdentity,
          invocation: b.invocation,
          recordedAt: r.recorded_at,
        };
      }
      const t = getTask(taskId);
      if (
        t.status !== 'queued' ||
        t.project !== request.project ||
        t.rev !== request.expectedRev ||
        t.queue_generation !== request.generation ||
        t.claim_id ||
        !t.worker_may_take
      )
        deny();
      const recorded = Date.now();
      db.prepare('insert into ordinary_no_start_fence values(?,?,?,?,?,?,?,?,?,?)').run(
        b.claimIdentity,
        b.invocation,
        taskId,
        JSON.stringify(request),
        stateVersion,
        owner,
        controller,
        spki,
        digest,
        recorded,
      );
      return {
        state: 'never-admitted',
        claimIdentity: b.claimIdentity,
        invocation: b.invocation,
        recordedAt: recorded,
      };
    }, true);
  };
}
export function readNeverAdmitted(db, id, body, who) {
  if (who?.via !== 'key' || who.role !== 'authority' || !/^authority:[a-z0-9-]{1,48}$/.test(who.id ?? ''))
    throw new HttpError(403, 'Нужен отдельный ключ чтения');
  const request = validateAuthorityRequest({ schema: body.schema, request: body.request });
  if (
    request.profileId !== 'bounded-engineering-v1' ||
    body.completionId !== request.invocation ||
    !exists(db, 'ordinary_no_start_fence')
  )
    deny();
  db.exec('savepoint read_never_admitted');
  try {
    const row = db
      .prepare('select * from ordinary_no_start_fence where claim=? and invocation=? and task_id=?')
      .get(request.claimIdentity, request.invocation, id);
    if (
      !row ||
      row.controller === who.id ||
      !Number.isSafeInteger(row.recorded_at) ||
      row.recorded_at <= 0 ||
      !Number.isSafeInteger(row.state_version) ||
      row.state_version <= 0 ||
      !isDeepStrictEqual(JSON.parse(row.request), request) ||
      row.admission_digest !== admissionDigest(id, request, { exclusive: true, pairOwner: row.owner })
    )
      deny();
    empty(db, id, request);
    const der = Buffer.from(row.controller_spki, 'base64');
    const key = createPublicKey({ key: der, type: 'spki', format: 'der' });
    if (
      key.asymmetricKeyType !== 'ed25519' ||
      key.export({ type: 'spki', format: 'der' }).toString('base64') !== row.controller_spki
    )
      deny();
    const result = {
      schema: 1,
      kind: 'never-admitted',
      taskId: id,
      startReceipt: null,
      verifiedRequest: request,
      stateVersion: row.state_version,
      completionId: request.invocation,
      controllerSpkiDerBase64: row.controller_spki,
      controllerSpkiSha256: hash(der),
      closureProofSha256: hash(canonicalReceiptJson(row)),
      terminalReceipt: null,
    };
    return { ...result, closureReceiptSha256: hash(canonicalReceiptJson(result)) };
  } finally {
    db.exec('release read_never_admitted');
  }
}
