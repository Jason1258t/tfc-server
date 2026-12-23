import { createHash } from 'node:crypto';
import { readHistoricalAuthorityPair } from './historical-authority-pair.mjs';
import { HttpError } from './util.mjs';

const hash = (x) => createHash('sha256').update(x).digest('hex');
const deny = () => {
  throw new HttpError(409, 'Каноническая квитанция использования не подтверждена');
};
// Канонический JSON: ключи объектов сортируются; порядок массивов сохраняется.
export function canonicalReceiptJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalReceiptJson).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + canonicalReceiptJson(value[k]))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}

// Только чтение committed-истории. Не является разрешением физического запуска.
export function readAuthorityConsumeReceipt(db, id, claim, invocation, principal) {
  db.exec('savepoint authority_receipt_read');
  try {
    const launch = db
      .prepare('select * from ordinary_launch where task_id=? and claim=? and invocation=?')
      .get(id, claim, invocation);
    const admission = db.prepare('select * from task_admissions where task_id=? and identity=?').get(id, claim);
    const control = db
      .prepare('select * from worker_reconcile_control where task_id=? and start_identity=?')
      .get(id, claim);
    if (
      !launch ||
      !admission ||
      !control ||
      !Number.isSafeInteger(launch.consumed) ||
      launch.consumed <= 0 ||
      launch.closed !== null ||
      control.revoked_at !== null ||
      control.completion_id !== null ||
      control.principal !== launch.principal
    )
      deny();
    const start = JSON.parse(launch.receipt);
    const savedStart = db.prepare('select * from worker_start_receipt where task_id=?').get(id);
    if (
      !savedStart ||
      savedStart.identity !== claim ||
      savedStart.queue_id !== start.queueId ||
      savedStart.generation !== start.generation ||
      savedStart.attempt !== start.attempt ||
      savedStart.project !== start.project ||
      savedStart.holder !== start.holder ||
      savedStart.committed_rev !== start.committedRev
    )
      deny();
    const { scope, proofs, owner } = readHistoricalAuthorityPair(db, id, claim, invocation, principal);
    if (savedStart.principal !== owner) deny();
    const envelope = {
      schema: 1,
      kind: 'consumed',
      startReceipt: start,
      invocation,
      admissionDigest: admission.digest,
      stateVersion: admission.state_version,
      consumedAt: launch.consumed,
      historicalScope: scope,
      controllerSpkiDerBase64: scope[15],
      controllerSpkiSha256: hash(Buffer.from(scope[15], 'base64')),
      pairProofSha256: hash(canonicalReceiptJson(proofs)),
    };
    return { ...envelope, receiptSha256: hash(canonicalReceiptJson(envelope)) };
  } catch {
    deny();
  } finally {
    db.exec('release authority_receipt_read');
  }
}
