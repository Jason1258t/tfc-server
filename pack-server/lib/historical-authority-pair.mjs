import { validEngineeringScope } from './engineering-scope.mjs';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { reconciliationClaimDigest } from './attempt-reconciliation.mjs';
const hash = (x) => createHash('sha256').update(x).digest('hex');
const deny = () => {
  throw Error('Историческая пара не подтверждена');
};
export function readHistoricalAuthorityPair(
  db,
  id,
  claim,
  invocation,
  principal,
  { terminal = false, unused = false } = {},
) {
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
    (unused ? terminal || launch.consumed !== 0 || launch.closed !== 'unused' : launch.consumed <= 0) ||
    control.principal !== launch.principal
  )
    deny();
  const start = JSON.parse(launch.receipt);
  const phases = unused ? ['start'] : terminal ? ['start', 'consume', 'terminal'] : ['start', 'consume'];
  if (start.devId !== id || start.claimIdentity !== claim) deny();
  const rows = db
    .prepare(
      "select * from ordinary_pair_receipt where claim=? and phase in ('start','consume','terminal') order by phase",
    )
    .all(claim);
  if (rows.length !== phases.length) deny();
  let scope;
  let owner;
  const proofs = [];
  for (const phase of phases) {
    const row = rows.find((r) => r.phase === phase);
    if (!row) deny();
    const [protocol, savedScope, step, binding] = JSON.parse(row.statement);
    if (
      protocol !== 'ocw-admission-pair-v1' ||
      step !== phase ||
      !Array.isArray(savedScope) ||
      ![18, 19].includes(savedScope.length) ||
      (savedScope.length === 19 &&
        !validEngineeringScope(
          savedScope[18],
          {
            project: savedScope[4],
            branch: savedScope[5],
            generation: savedScope[7],
            attempt: savedScope[8],
            invocation: savedScope[10],
            // The signed providerRoute can only be created by a second-lane policy;
            // the verified request additionally binds executorId via admissionDigest.
            ...(savedScope[18]?.providerRoute && { executorId: 'freellmapi' }),
          },
          id,
        ))
    )
      deny();
    if (scope && !isDeepStrictEqual(scope, savedScope)) deny();
    scope = savedScope;
    owner = 'pair:' + hash(JSON.stringify(scope));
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
      row.owner !== 'pair:' + hash(JSON.stringify(scope))
    )
      deny();
    if (
      !isDeepStrictEqual(binding.start, start) ||
      binding.principal !== scope[1] ||
      (phase === 'terminal'
        ? binding.phase !== undefined ||
          binding.invocation !== undefined ||
          typeof binding.completionId !== 'string' ||
          !/^[a-f0-9-]{36}$/.test(binding.completionId) ||
          typeof binding.fence !== 'string' ||
          !/^[a-f0-9]{64}$/.test(binding.fence)
        : binding.phase !== phase || binding.invocation !== invocation) ||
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
  if (control.claim_digest !== reconciliationClaimDigest(id, { ...start, baseRev: start.committedRev }, owner)) deny();
  return {
    launch,
    admission,
    control,
    start,
    scope,
    owner,
    proofs,
    terminalBinding: terminal ? JSON.parse(rows.find((r) => r.phase === 'terminal').statement)[3] : null,
  };
}
