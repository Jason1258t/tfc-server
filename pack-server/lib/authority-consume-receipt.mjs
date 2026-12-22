import { createHash, createPublicKey, verify } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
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
    if (start.devId !== id || start.claimIdentity !== claim) deny();
    const rows = db
      .prepare("select * from ordinary_pair_receipt where claim=? and phase in ('start','consume') order by phase")
      .all(claim);
    if (rows.length !== 2) deny();
    let scope;
    const proofs = [];
    for (const phase of ['start', 'consume']) {
      const row = rows.find((r) => r.phase === phase);
      if (!row) deny();
      const [protocol, savedScope, step, binding] = JSON.parse(row.statement);
      if (
        protocol !== 'ocw-admission-pair-v1' ||
        step !== phase ||
        !Array.isArray(savedScope) ||
        savedScope.length !== 18
      )
        deny();
      if (scope && !isDeepStrictEqual(scope, savedScope)) deny();
      scope = savedScope;
      if (
        !scope
          .slice(0, 3)
          .every(
            (x) => typeof x === 'string' && x.length > 0 && x.length <= 512 && x.trim() === x && !x.startsWith('pair:'),
          )
      )
        deny();
      const historicalKeys = scope.slice(14, 18).map((encoded, index) => {
        if (index === 0 && encoded === null) return null;
        if (typeof encoded !== 'string' || encoded.length > 1024) deny();
        const der = Buffer.from(encoded, 'base64');
        const key = createPublicKey({ key: der, type: 'spki', format: 'der' });
        if (
          key.asymmetricKeyType !== 'ed25519' ||
          key.export({ type: 'spki', format: 'der' }).toString('base64') !== encoded
        )
          deny();
        return key;
      });
      const [operatorKey, controllerKey, effectKey, observerKey] = historicalKeys;
      if (
        controllerKey.equals(effectKey) ||
        observerKey.equals(controllerKey) ||
        observerKey.equals(effectKey) ||
        (operatorKey &&
          (operatorKey.equals(controllerKey) || operatorKey.equals(effectKey) || operatorKey.equals(observerKey)))
      )
        deny();

      if (
        new Set(scope.slice(0, 3)).size !== 3 ||
        scope.slice(0, 3).includes(principal) ||
        scope[1] !== launch.principal ||
        scope[3] !== id ||
        scope[4] !== start.project ||
        scope[6] !== start.queueId ||
        scope[7] !== start.generation ||
        scope[8] !== start.attempt ||
        scope[9] !== start.committedRev - 1 ||
        scope[10] !== invocation ||
        row.owner !== 'pair:' + hash(JSON.stringify(scope)) ||
        savedStart.principal !== row.owner
      )
        deny();
      if (
        !isDeepStrictEqual(binding.start, start) ||
        binding.principal !== scope[1] ||
        binding.phase !== phase ||
        binding.invocation !== invocation ||
        binding.admissionDigest !== admission.digest ||
        binding.stateVersion !== admission.state_version
      )
        deny();
      for (const [index, signature] of [
        [15, row.controller],
        [17, row.observer],
      ]) {
        const der = Buffer.from(scope[index], 'base64');
        const key = createPublicKey({ key: der, type: 'spki', format: 'der' });
        if (
          key.asymmetricKeyType !== 'ed25519' ||
          key.export({ type: 'spki', format: 'der' }).toString('base64') !== scope[index] ||
          !verify(null, Buffer.from(row.statement), key, signature)
        )
          deny();
      }
      proofs.push({
        phase,
        statement: row.statement,
        controllerSignature: Buffer.from(row.controller).toString('base64'),
        observerSignature: Buffer.from(row.observer).toString('base64'),
      });
    }
    const expectedControl = hash(
      JSON.stringify([
        'pair-v1',
        'pair:' + hash(JSON.stringify(scope)),
        id,
        start.attempt,
        start.committedRev,
        claim,
        start.generation,
        start.queueId,
      ]),
    );
    if (control.claim_digest !== expectedControl) deny();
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
