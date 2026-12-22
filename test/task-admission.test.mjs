import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDev } from '../pack-server/lib/dev.mjs';
import { startAdmission } from '../ocw-server/lib/start-admission.mjs';
import { openTaskStoreTfc } from '../ocw-server/lib/task-store-tfc.mjs';

test('Адресный старт TaskService без публикации в Pack', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'admission-'));
  const dev = openDev(dir, { admissionPrincipal: 'trusted' });
  t.after(() => {
    dev.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const who = { via: 'key', role: 'worker', id: 'trusted', name: 'Service' };
  const post = (path, b, key = who) => dev.route('POST', path.split('/'), new URLSearchParams(), b, key);
  const [, { task }] = await post(
    'tasks',
    { status: 'queued', project: 'example', title: 'Проверка' },
    { ...who, role: 'admin' },
  );
  const { id, project, queueGeneration: generation, rev: expectedRev } = task;
  const queueId = randomUUID(),
    claimIdentity = randomUUID();
  const request = {
    queueId,
    claimIdentity,
    project,
    generation,
    expectedRev,
    attempt: 1,
    executorId: 'main',
    profileId: 'ordinary-free',
  };
  const route = 'tasks/' + id + '/start-admitted';
  const row = {
    queueId,
    project,
    devId: id,
    trackerRev: expectedRev,
    executorId: 'main',
    executionProfileId: request.profileId,
    attempts: 1,
    queueGeneration: generation,
  };
  const snapshot = {
    stateVersion: 5,
    publishedBy: 'main',
    publishedAt: Date.now(),
    instances: [{ id: 'main', paused: false }],
    paused: false,
    currentByExecutor: { main: row },
  };
  const taskStore = openTaskStoreTfc({ packBase: 'http://127.0.0.1:1', packToken: 'test' });
  let writes = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:1/dev/' + route);
    writes++;
    const [, result] = await post(route, JSON.parse(options.body));
    return Response.json(result);
  });
  const args = {
    principal: 'daemon',
    workerId: 'main',
    who: { role: 'worker', id: 'daemon' },
    request,
    snapshot,
    taskStore,
    ref: 'tfc:pack/pack:' + id,
  };
  for (const patch of [
    { paused: true },
    { publishedAt: Date.now() - 20000 },
    { currentByExecutor: { main: row, other: row } },
    { instances: [] },
  ]) {
    await assert.rejects(startAdmission({ ...args, snapshot: { ...snapshot, ...patch } }), { status: 409 });
  }
  await assert.rejects(startAdmission({ ...args, ref: 'tfc:pack/other:' + id }), { status: 409 });
  assert.equal(writes, 0);
  const b = { ...request, stateVersion: 5, expiresAt: Date.now() + 5000 };
  await assert.rejects(post(route, b, { ...who, id: 'other' }), { status: 403 });
  for (const patch of [
    { expectedRev: expectedRev + 1 },
    { expiresAt: Date.now() - 1 },
    { generation: generation + 1 },
  ]) {
    await assert.rejects(post(route, { ...b, ...patch }), { status: 409 });
  }
  const lookup = 'tasks/' + id + '/admitted-receipt';
  await assert.rejects(post(lookup, request), { status: 404 });
  const first = await startAdmission(args);
  assert.deepEqual((await post(lookup, request))[1], { task: first.task, startReceipt: first.startReceipt });
  await assert.rejects(post(lookup, request, { ...who, id: 'wrong' }), { status: 403 });
  for (const patch of [
    { executorId: 'freellmapi' },
    { generation: generation + 1 },
    { expectedRev: expectedRev + 1 },
    { note: 'другая' },
  ])
    await assert.rejects(post(lookup, { ...request, ...patch }), { status: 409 });
  assert.equal(first.task.rev, expectedRev + 1);
  assert.equal(first.task.status, 'doing');
  assert.equal(first.startReceipt.claimIdentity, claimIdentity);
  assert.deepEqual(await startAdmission(args), first);
  await assert.rejects(post(route, { ...b, profileId: 'changed' }), { status: 409 });
  await assert.rejects(post(route, { ...b, claimIdentity: randomUUID() }), { status: 409 });
});

for (const scenario of ['review', 'revoke', 'changed', 'restart', 'missing'])
  test('Завершение адресного запуска без снимка Pack — ' + scenario, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'terminal-'));
    const who = { via: 'key', role: 'worker', id: 'trusted', name: 'ocworker' };
    let proof = false;
    const options = {
      admissionPrincipal: who.id,
      authorizeReconciliationControl: (k) => k.id === who.id,
      authorizeReconciliationController: (k) => k.id === who.id,
      verifyAdmissionExclusion:
        scenario === 'missing'
          ? undefined
          : (binding) => binding.stateVersion === 5 && binding.start.claimIdentity === claimIdentity,
      verifyReconciliationAuthority: (b) =>
        proof && {
          kind: 'accepted',
          safeTerminal: true,
          noCompetingClaim: true,
          deliverySatisfied: true,
          reportId: b.reportId,
        },
    };
    let dev = openDev(dir, options);
    t.after(() => {
      dev.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const post = async (path, b, key = who) =>
      (await dev.route('POST', path.split('/'), new URLSearchParams(), b, key))[1];
    const { task } = await post(
      'tasks',
      { status: 'queued', project: 'example', title: 'Проверка' },
      { ...who, role: 'admin' },
    );
    const { id, project, queueGeneration: generation, rev: expectedRev } = task;
    const queueId = randomUUID(),
      claimIdentity = randomUUID(),
      attempt = 1,
      baseRev = expectedRev + 1;
    const claim = { queueId, claimIdentity, generation, attempt };
    const path = 'tasks/' + id + '/';
    await post(path + 'start-admitted', {
      ...claim,
      project,
      executorId: 'main',
      profileId: 'ordinary-free',
      stateVersion: 5,
      expectedRev,
      expiresAt: Date.now() + 10000,
    });
    await post(path + 'notes', { kind: 'report', text: 'Отчёт стенда' });
    const fence = dev.attemptReconciliation.fence(id, who, claimIdentity);
    const intent = { ...claim, baseRev, completionId: randomUUID(), fence };
    const arm = () => post(path + 'reconciliation-arm', intent);
    const finish = () => post(path + 'reconcile-attempt-ordered', intent);
    if (scenario === 'missing') {
      await assert.rejects(arm(), { status: 409 });
    } else {
      assert.equal((await arm()).control.state, 'armed');
      await assert.rejects(finish(), { status: 409 });
      if (scenario === 'revoke') await post(path + 'reconciliation-revoke', { ...claim, baseRev });
      if (scenario === 'changed') await post(path + 'notes', { text: 'Внешнее изменение' });
      if (scenario === 'restart') {
        dev.close();
        dev = openDev(dir, options);
      }
    }
    proof = true;
    if (['review', 'restart'].includes(scenario)) {
      const final = await finish();
      assert.equal(final.receipt.status, 'review');
      assert.deepEqual(await finish(), final);
      assert.equal(dev.getTask(id).rev, baseRev + 1);
    } else {
      await assert.rejects(finish(), { status: 409 });
      assert.equal(dev.getTask(id).status, 'doing');
    }
  });
