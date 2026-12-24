import { createHash, randomUUID, verify } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { engineeringProfile, sybilRouteOpen } from './engineering-scope.mjs';
import { HttpError } from './util.mjs';

function deny() {
  throw new HttpError(409, 'Не подтверждена связь допуска с контроллером');
}

// Только явная полная композиция openDev. Закрытых ключей ролей у Pack нет.
// Поставщик подписей отдельно проверяет факты для каждой роли. Подпись не заменяет блокировку.
export function admissionPairScope(admission, policy, keys, observer) {
  const {
    principal: controller,
    operatorId,
    devId,
    project,
    branch,
    queueId,
    generation,
    attempt,
    baseRev,
    invocation,
    commit,
    artifact,
    criterion,
    operatorKey,
  } = policy;
  const { controller: first, witness: second } = keys;
  const fingerprint = (key) => key.export({ type: 'spki', format: 'der' }).toString('base64');
  return Object.freeze([
    admission,
    controller,
    operatorId,
    devId,
    project,
    branch,
    queueId,
    generation,
    attempt,
    baseRev,
    invocation,
    commit,
    artifact ?? null,
    criterion,
    operatorKey ? fingerprint(operatorKey) : null,
    fingerprint(first),
    fingerprint(second),
    fingerprint(observer),
    ...(policy.engineeringScope
      ? [
          {
            sourceCommit: policy.engineeringScope.sourceCommit,
            repository: policy.engineeringScope.repository,
            destinationRef: policy.engineeringScope.destinationRef,
            scopeSha256: policy.engineeringScope.scopeSha256,
            ...(policy.engineeringScope.providerRoute && {
              providerRoute: {
                provider: policy.engineeringScope.providerRoute.provider,
                model: policy.engineeringScope.providerRoute.model,
                transport: policy.engineeringScope.providerRoute.transport,
                freeUntil: policy.engineeringScope.providerRoute.freeUntil,
              },
            }),
          },
        ]
      : []),
  ]);
}

export function admissionPair({ db, admission, policy, keys, attest, exclude }) {
  const {
    principal: controller,
    operatorId,
    devId,
    project,
    branch,
    queueId,
    generation,
    attempt,
    baseRev,
    invocation,
    operatorKey,
  } = policy ?? {};
  const roles = [admission, controller, operatorId];
  if (
    !roles.every((x) => typeof x === 'string' && x.trim() === x && x && !x.startsWith('pair:')) ||
    new Set(roles).size !== 3 ||
    typeof attest?.read !== 'function' ||
    typeof exclude !== 'function' ||
    !keys
  )
    deny();
  const { controller: first, witness: second } = keys;
  const observer = attest.key;
  if (
    observer?.type !== 'public' ||
    observer.asymmetricKeyType !== 'ed25519' ||
    observer.equals(first) ||
    observer.equals(second) ||
    (operatorKey && observer.equals(operatorKey))
  )
    deny();
  const scope = admissionPairScope(admission, policy, keys, observer);
  // Старый Pack не может использовать квитанцию как квитанцию одного из двух ключей.
  const owner = 'pair:' + createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  db.exec(`create table if not exists ordinary_pair_receipt (
    claim text not null, phase text not null, owner text not null, statement text not null,
    controller blob not null, observer blob not null, primary key(claim,phase))`);
  const write = db.prepare('insert into ordinary_pair_receipt values(?,?,?,?,?,?) on conflict do nothing');
  const read = db.prepare(`select r.*,a.digest,a.state_version from ordinary_pair_receipt r
    join task_admissions a on r.claim=a.identity where a.task_id=? and r.claim=? and r.phase=? and r.owner=?`);
  function valid(key, message, sig) {
    return sig instanceof Uint8Array && sig.length === 64 && verify(null, Buffer.from(message), key, sig);
  }
  function stored(claim, phase) {
    const row = read.get(devId, claim, phase, owner);
    if (!row || !valid(first, row.statement, row.controller) || !valid(observer, row.statement, row.observer)) deny();
    const [protocol, bound, step, proof] = JSON.parse(row.statement);
    if (
      protocol !== 'ocw-admission-pair-v1' ||
      JSON.stringify(bound) !== JSON.stringify(scope) ||
      step !== phase ||
      proof.start.claimIdentity !== claim ||
      proof.admissionDigest !== row.digest ||
      proof.stateVersion !== row.state_version
    )
      deny();
    return proof;
  }
  function check(binding) {
    const { start, phase } = binding;
    if (
      binding.principal !== controller ||
      start.devId !== devId ||
      start.project !== project ||
      start.queueId !== queueId ||
      start.generation !== generation ||
      start.attempt !== attempt ||
      (phase && binding.invocation !== invocation)
    )
      deny();
    const issued = Date.now();
    const message = JSON.stringify([
      'ocw-admission-pair-v1',
      scope,
      phase ?? 'terminal',
      binding,
      issued,
      randomUUID(),
    ]);
    try {
      const pair = attest.read(message);
      if (pair instanceof Promise) pair.catch(() => {});
      if (
        !pair?.then &&
        valid(first, message, pair.controller) &&
        valid(observer, message, pair.witness) &&
        Date.now() >= issued &&
        Date.now() < issued + (!phase && policy.engineeringScope ? 10000 : 5000) &&
        write.run(start.claimIdentity, phase ?? 'terminal', owner, message, pair.controller, pair.witness).changes === 1
      )
        return;
    } catch (error) {
      if (!phase && policy.engineeringScope && error?.status===503) throw error;
      /* Нет подтверждения. */
    }
    deny();
  }
  return Object.freeze({
    criterion: policy.criterion,
    engineeringScope: policy.engineeringScope,
    controller,
    owner,
    authorize(id, claim, completion) {
      if (id !== devId) deny();
      if (completion) {
        const control = db
          .prepare(
            'select start_identity from worker_reconcile_control where task_id=? and completion_id=? and principal=?',
          )
          .get(id, completion, controller);
        if (!control) deny();
        claim = control.start_identity;
      }
      if (typeof claim !== 'string') deny();
      stored(claim, 'start');
    },
    match(id, b) {
      if (
        Number(id) !== devId ||
        b.project !== project ||
        b.branch !== branch ||
        b.queueId !== queueId ||
        b.generation !== generation ||
        b.attempt !== attempt ||
        b.expectedRev !== baseRev ||
        b.invocation !== invocation ||
        (policy.engineeringScope
          ? b.profileId !== engineeringProfile || !isDeepStrictEqual(b.engineeringScope, policy.engineeringScope)
          : b.profileId === engineeringProfile || b.engineeringScope !== undefined)
      )
        deny();
    },
    verify(binding) {
      if (binding.phase && !sybilRouteOpen(policy.engineeringScope)) deny();
      if (binding.phase !== 'start') {
        const prior = stored(binding.start.claimIdentity, binding.phase === 'consume' ? 'start' : 'consume');
        if (
          prior.admissionDigest !== binding.admissionDigest ||
          prior.stateVersion !== binding.stateVersion ||
          JSON.stringify(prior.start) !== JSON.stringify(binding.start)
        )
          deny();
      }
      check(binding);
      const proof = exclude(binding);
      if (
        binding.phase &&
        policy.engineeringScope?.providerRoute &&
        (!sybilRouteOpen(policy.engineeringScope) ||
          proof?.validUntil > policy.engineeringScope.providerRoute.freeUntil)
      )
        deny();
      return proof;
    },
  });
}
