import { join } from 'node:path';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, randomUUID, createHash } from 'node:crypto';
const { createOrdinaryTaskServiceReconciliation, createTaskServiceLauncher } = await import(
  join(process.env.OCW_WORKER_DIR, 'task-service-reconciliation.mjs')
);
export const criterion = 'Проверить правку';
export function prepare({ task, queueId, claimIdentity, who }) {
  const { project, id: devId, queueGeneration: generation, rev: baseRev } = task;
  const invocation = randomUUID(),
    branch = 'feat/fixture';
  const keys = {
    controller: generateKeyPairSync('ed25519'),
    witness: generateKeyPairSync('ed25519'),
  };
  const authorized = (k) => k.id === who.id;
  const commit = 'b'.repeat(40);
  let reservation;
  const options = {
    ordinaryLaunchControl: true,
    admissionPrincipal: who.id,
    authorizeReconciliationControl: authorized,
    authorizeReconciliationController: authorized,
    // Только стенд. Резерв привязан к подготовленному заданию и не берётся из HTTP.
    verifyAdmissionExclusion(binding) {
      const { start, phase, stateVersion, admissionDigest } = binding;
      if (
        binding.principal !== who.id ||
        start.devId !== devId ||
        start.claimIdentity !== claimIdentity ||
        start.queueId !== queueId ||
        start.generation !== generation ||
        start.attempt !== 1 ||
        start.project !== project ||
        start.committedRev !== baseRev + 1
      )
        return false;
      if (phase === 'start' && !reservation && binding.invocation === invocation)
        reservation = { stateVersion, admissionDigest, validUntil: Date.now() + 10000 };
      if (!reservation || reservation.stateVersion !== stateVersion || reservation.admissionDigest !== admissionDigest)
        return false;
      if (!phase) return Boolean(binding.completionId && binding.fence);
      if (!['start', 'consume'].includes(phase) || binding.invocation !== invocation) return false;
      return { binding, exclusive: true, validUntil: reservation.validUntil };
    },
    ordinaryEvidenceKeys: {
      controller: keys.controller.publicKey,
      witness: keys.witness.publicKey,
    },
    ordinaryCheckPolicy: {
      operatorId: 'fixture-admin',
      principal: who.id,
      branch,
      criterion,
      devId,
      project,
      queueId,
      generation,
      attempt: 1,
      baseRev,
      invocation,
      commit,
      artifact: 'a'.repeat(64),
    },
  };
  async function run({ url, daemon, controller, dev, terminalIntent, executorId, profileId, lost }) {
    const api = createOrdinaryTaskServiceReconciliation({
      url,
      token: controller.key,
      launch: createTaskServiceLauncher({ url, token: daemon.key, project }),
      project,
      refPrefix: 'tfc:pack/pack:',
    });
    assert.equal(await api.negotiate(), 'v3');
    const expected = {
      devId,
      queueId,
      generation,
      attempt: 1,
      baseRev,
      claimIdentity,
      project,
      holder: 'ocworker',
      executorId,
      profileId,
    };
    let start;
    const launch = () =>
      api.startExclusive(expected, branch, invocation, (r) => {
        if (start) assert.deepEqual(r, start);
        start = r;
        return true;
      });
    const first = await launch();
    assert.equal(first.state, lost ? 'unknown' : 'started');
    assert.ok(start);
    assert.equal((await launch()).state, 'unknown');
    const { createTaskServiceClient } = await import(join(process.env.OCW_WORKER_DIR, 'task-service-client.mjs'));
    const client = createTaskServiceClient({ url, token: daemon.key, project, instanceId: executorId });
    await assert.rejects(
      client.consumeLaunch('tfc:pack/pack:' + devId, devId, { ...expected, expectedRev: baseRev, branch, invocation }),
      { statusCode: 409 },
    );
    const route = async (method, suffix = '', body = {}) =>
      (await dev.route(method, ['tasks', String(devId), ...suffix], new URLSearchParams(), body, who))[1];
    assert.equal((await route('GET')).task.status, 'doing');
    if (lost) {
      // Первый ответ на отзыв теряется. Старый клиент не должен подтвердить остановку
      // ни при сверке после обрыва, ни при получении прямого ответа на повтор.
      for (let i = 0; i < 2; i++) {
        const result = await api.revoke(start);
        assert.ok(['unknown', 'stop-pending'].includes(result.state));
      }
      const ref = encodeURIComponent('tfc:pack/pack:' + devId);
      const response = await fetch(url + '/tasks/' + ref + '/reconciliation-control?claimIdentity=' + claimIdentity, {
        headers: { authorization: 'Bearer ' + controller.key },
      });
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).control, {
        state: 'stop-pending',
        terminal: 'revoked',
        launch: { state: 'consumed', claimIdentity, invocation },
      });
      assert.equal((await route('GET')).task.status, 'doing');
      return;
    }
    const artifact = { sourceCommit: commit, changes: [] };
    const digest = createHash('sha256').update(JSON.stringify(artifact)).digest('hex');
    const { notes } = await route('POST', ['notes'], {
      kind: 'report',
      text: 'ordinary-review.json sha256 ' + digest,
    });
    const fence = await api.readFence(start);
    const binding = {
      principal: who.id,
      completionId: randomUUID(),
      start,
      reportId: notes.find((n) => n.kind === 'report').id,
      fence,
    };
    const issuedAt = Date.now();
    function publish(source, data) {
      const record = {
        binding,
        invocation,
        issuedAt,
        validUntil: issuedAt + 30000,
        outcome: 'failed',
        ...data,
      };
      const payload = JSON.stringify({
        protocol: 'ocw-ordinary-v1',
        source,
        record,
      });
      return api.publishEvidence(binding, source, {
        payload,
        signature: sign(null, Buffer.from(payload), keys[source].privateKey).toString('base64'),
      });
    }
    assert.equal((await publish('controller', { released: true, exclusiveTerminal: true })).proof, null);
    assert.equal(
      (
        await publish('witness', {
          noIrreversibleEffect: true,
          safeRemainder: true,
          requiredDelivery: 'none-pending',
          acceptance: 'incomplete',
          artifact,
          remainder: { num: 1, criterion, reason: 'local-validation-failed' },
        })
      ).proof.kind,
      'releasable',
    );
    const intent = terminalIntent(start, fence, binding.completionId);
    const result = await api.deliver(intent);
    assert.equal(result.state, 'committed');
    assert.equal(result.receipt.status, 'todo');
    assert.deepEqual(await api.deliver(intent), result);
    assert.equal((await route('GET')).task.status, 'todo');
  }
  return { options, run };
}
