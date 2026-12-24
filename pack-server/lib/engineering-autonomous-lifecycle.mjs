import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { HttpError } from './util.mjs';
const uuid = (x) => typeof x === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x);
const hex = (x) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const exact = (x, keys) =>
  x && typeof x === 'object' && !Array.isArray(x) && same(Object.keys(x).sort(), [...keys].sort());
const deny = () => {
  throw new HttpError(409, 'Autonomous engineering lifecycle held');
};
const digest = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex');

/** Dedicated paired controller is a transport, not an operator. The only note
 * created is a content-addressed report after independently verified drain.
 * The check submission still requires the existing pinned independent
 * operator + effect signatures. Receipt and effect update commit together. */
export function openAutonomousEngineeringLifecycle({
  db,
  tx,
  policy,
  pair,
  readStartReceipt,
  fence,
  readControl,
  exclude,
  approveCheck,
  addNote,
}) {
  if (
    !policy?.engineeringScope ||
    !pair ||
    typeof approveCheck !== 'function' ||
    typeof exclude !== 'function' ||
    typeof readControl !== 'function'
  )
    return null;
  db.exec(`create table if not exists engineering_lifecycle_report(
    claim text primary key, invocation text unique not null, completion text unique not null,
    task_id integer not null, artifact text not null, report_id integer unique not null, recorded_at integer not null);
    create table if not exists engineering_lifecycle_check(
    claim text primary key, report_id integer unique not null, completion text unique not null,
    payload_sha text not null, result text not null, recorded_at integer not null);
    create trigger if not exists engineering_lifecycle_report_no_update before update on engineering_lifecycle_report begin select raise(abort,'OCW_LIFECYCLE_IMMUTABLE'); end;
    create trigger if not exists engineering_lifecycle_report_no_delete before delete on engineering_lifecycle_report begin select raise(abort,'OCW_LIFECYCLE_IMMUTABLE'); end;
    create trigger if not exists engineering_lifecycle_check_no_update before update on engineering_lifecycle_check begin select raise(abort,'OCW_LIFECYCLE_IMMUTABLE'); end;
    create trigger if not exists engineering_lifecycle_check_no_delete before delete on engineering_lifecycle_check begin select raise(abort,'OCW_LIFECYCLE_IMMUTABLE'); end;`);
  const reportGet = db.prepare('select * from engineering_lifecycle_report where claim=?');
  const checkGet = db.prepare('select * from engineering_lifecycle_check where claim=?');
  function controller(id, who) {
    if (Number(id) !== policy.devId || who?.via !== 'key' || who.role !== 'worker' || who.id !== pair.controller)
      deny();
  }
  function reportReceipt(row, replayed) {
    return {
      schema: 1,
      taskId: row.task_id,
      claimIdentity: row.claim,
      invocation: row.invocation,
      completionId: row.completion,
      artifact: row.artifact,
      reportId: row.report_id,
      recordedAt: row.recorded_at,
      replayed,
    };
  }
  function report(id, who, b) {
    controller(id, who);
    if (
      !exact(b, ['claimIdentity', 'invocation', 'completionId', 'artifact']) ||
      !uuid(b.claimIdentity) ||
      b.invocation !== policy.invocation ||
      !uuid(b.completionId) ||
      !hex(b.artifact)
    )
      deny();
    return tx(() => {
      const previous = reportGet.get(b.claimIdentity);
      if (previous) {
        if (
          previous.task_id !== Number(id) ||
          previous.invocation !== b.invocation ||
          previous.completion !== b.completionId ||
          previous.artifact !== b.artifact
        )
          deny();
        return reportReceipt(previous, true);
      }
      const { startReceipt } = readStartReceipt(id, b.claimIdentity, who);
      const launch = db.prepare('select * from ordinary_launch where claim=?').get(b.claimIdentity);
      const admission = db
        .prepare('select digest,state_version from task_admissions where task_id=? and identity=?')
        .get(Number(id), b.claimIdentity);
      const control = db
        .prepare('select * from worker_reconcile_control where task_id=? and start_identity=?')
        .get(Number(id), b.claimIdentity);
      if (
        !launch ||
        launch.task_id !== Number(id) ||
        launch.principal !== who.id ||
        launch.invocation !== b.invocation ||
        !Number.isSafeInteger(launch.consumed) ||
        launch.consumed <= 0 ||
        launch.closed !== null ||
        !same(JSON.parse(launch.receipt), startReceipt) ||
        !admission ||
        !control ||
        control.principal !== who.id ||
        control.completion_id !== null ||
        (control.revoked_at !== null && readControl(Number(id), who, b.claimIdentity).state !== 'stop-pending')
      )
        deny();
      // Verify fresh independent physical exclusion but do not consume the
      // terminal pair's one-shot attestation; terminal reconcile still does that.
      const priorFence = fence(id, who, b.claimIdentity);
      try {
        if (
          exclude(
            Object.freeze({
              principal: who.id,
              start: Object.freeze({ ...startReceipt }),
              completionId: b.completionId,
              fence: priorFence,
              admissionDigest: admission.digest,
              stateVersion: admission.state_version,
            }),
          ) !== true
        )
          deny();
      } catch {
        deny();
      }
      const at = Date.now();
      const note = addNote.run(Number(id), 'ocworker', 'report', 'ordinary-review.json sha256 ' + b.artifact, at);
      const reportId = Number(note.lastInsertRowid);
      if (!Number.isSafeInteger(reportId) || reportId <= 0) deny();
      db.prepare('insert into engineering_lifecycle_report values(?,?,?,?,?,?,?)').run(
        b.claimIdentity,
        b.invocation,
        b.completionId,
        Number(id),
        b.artifact,
        reportId,
        at,
      );
      return reportReceipt(reportGet.get(b.claimIdentity), false);
    }, true);
  }
  function checkSigned(id, who, b) {
    controller(id, who);
    if (
      !exact(b, ['scope', 'signature', 'operatorSignature']) ||
      !b.scope ||
      !b.scope.receipt ||
      typeof b.signature !== 'string' ||
      typeof b.operatorSignature !== 'string'
    )
      deny();
    const s = b.scope,
      claim = s.receipt.claimIdentity;
    if (!uuid(claim) || s.invocation !== policy.invocation) deny();
    return tx(() => {
      const row = reportGet.get(claim);
      if (
        !row ||
        row.task_id !== Number(id) ||
        row.invocation !== s.invocation ||
        row.report_id !== s.reportId ||
        row.artifact !== s.artifact
      )
        deny();
      const sha = digest(b),
        previous = checkGet.get(claim);
      if (previous) {
        if (
          previous.report_id !== row.report_id ||
          previous.completion !== row.completion ||
          previous.payload_sha !== sha
        )
          deny();
        return JSON.parse(previous.result);
      }
      // This authority exists only for this exact route. The scoped controller
      // never receives operator credentials or general admin access. The existing
      // approveCheck verifies both separately pinned operator/effect signatures.
      const fixed = Object.freeze({
        id: policy.operatorId,
        name: 'Закреплённый оператор engineering',
        role: 'admin',
        via: 'key',
      });
      const result = approveCheck(fixed, String(id), b);
      db.prepare('insert into engineering_lifecycle_check values(?,?,?,?,?,?)').run(
        claim,
        row.report_id,
        row.completion,
        sha,
        JSON.stringify(result),
        Date.now(),
      );
      return result;
    }, true);
  }
  function assertCompletion(action, b) {
    if (
      ![
        'reconciliation-evidence',
        'reconciliation-stop-evidence',
        'reconciliation-arm',
        'reconcile-attempt-ordered',
        'reconciliation-accepted-recovery',
      ].includes(action)
    )
      return;
    if (!uuid(b.claimIdentity)) return; // the existing route validates malformed requests
    const row = reportGet.get(b.claimIdentity);
    if (!row) return;
    let completion = b.completionId;
    if (action === 'reconciliation-evidence' || action === 'reconciliation-stop-evidence') {
      try {
        completion = JSON.parse(b.payload).record.binding.completionId;
      } catch {
        deny();
      }
    }
    if (completion !== row.completion) deny();
  }
  return { report, checkSigned, assertCompletion };
}
