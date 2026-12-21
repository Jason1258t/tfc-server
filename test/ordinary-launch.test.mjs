import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { openDev } from '../pack-server/lib/dev.mjs';

const controller = { via: 'key', role: 'worker', name: 'ocworker', id: 'local-controller' };
const admin = { via: 'key', role: 'admin', name: 'operator', id: 'fixture-admin' };
const authorized = (who) => who.id === controller.id;
const options = {
  ordinaryLaunchControl: true,
  authorizeReconciliationControl: authorized,
  authorizeReconciliationController: authorized,
  verifyReconciliationAuthority: () => null,
};
const conflict = { status: 409 };

for (const consumed of [false, true])
  test('Общий допуск Pack, разрешение использовано — ' + consumed, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pack-launch-'));
    const old = openDev(dir);
    let current = openDev(dir, options);
    t.after(async () => {
      old.close();
      current.close();
      await rm(dir, { recursive: true, force: true });
    });
    const post = (path, b, who = controller, db = current) =>
      db.route('POST', path.split('/'), new URLSearchParams(), b, who).then(([, data]) => data);
    const { task } = await post('tasks', { title: 'local', project: 'fixture-docs', status: 'queued' }, admin);
    const endpoint = 'tasks/' + task.id + '/';
    const invocation = randomUUID(),
      claimIdentity = randomUUID();
    const queueClaim = { id: randomUUID(), generation: task.queueGeneration, attempt: 1, claimIdentity };
    const start = {
      invocation,
      queueClaim,
      baseRev: task.rev,
      executorId: 'freellmapi',
      profileId: 'ordinary-local-code-v1',
      branch: 'feat/fixture',
    };
    const selected = {
      devId: task.id,
      project: task.project,
      queueId: queueClaim.id,
      queueGeneration: task.queueGeneration,
      trackerRev: task.rev,
      executorId: start.executorId,
      executionProfileId: start.profileId,
      attempt: { number: 1 },
    };
    const slots = { main: null, freellmapi: selected };
    const publish = (extra = {}) =>
      current.route(
        'PUT',
        ['worker'],
        new URLSearchParams(),
        { current: selected, currentByExecutor: slots, waiting: [], ...extra },
        controller,
      );
    const rival = { ...selected, queueId: randomUUID() };
    const conflicts = [
      { current: rival },
      { currentByExecutor: { ...slots, another: rival } },
      { current: { ...selected, attempt: { number: 2 } } },
      { activeByProvider: { nvidia: rival } },
      { instances: [{ id: 'other', current: rival }] },
      { waiting: [rival] },
    ];
    for (const bad of conflicts) {
      await publish(bad);
      await assert.rejects(post(endpoint + 'reconcile-start-exclusive', start), conflict);
    }
    await publish();
    await assert.rejects(post(endpoint + 'reconcile-start-exclusive', { ...start, invocation: 'invalid' }), conflict);
    const { startReceipt } = await post(endpoint + 'reconcile-start-exclusive', start);
    const launch = () => post(endpoint + 'reconcile-launch', { invocation, claimIdentity });
    await assert.rejects(post(endpoint + 'reconcile-launch', { invocation: randomUUID(), claimIdentity }), conflict);
    await assert.rejects(
      post(endpoint + 'reconcile-launch', { invocation, claimIdentity }, { ...controller, id: 'other' }),
      { status: 403 },
    );
    for (const bad of conflicts) {
      await publish(bad);
      await assert.rejects(launch(), conflict);
    }
    await publish();
    if (consumed) {
      assert.deepEqual((await launch()).launch, { invocation, claimIdentity });
      current.close();
      current = openDev(dir, options);
      await assert.rejects(launch(), conflict);
    }
    await assert.rejects(post(endpoint + 'start', { queueClaim }, controller, old), conflict);
    const stop = {
      claimIdentity,
      baseRev: startReceipt.committedRev,
      attempt: 1,
      generation: queueClaim.generation,
      queueId: queueClaim.id,
    };
    assert.equal((await post(endpoint + 'reconciliation-revoke', stop)).control.state, 'revoked');
    await assert.rejects(launch(), conflict);
    const body = { takeover: true, branch: 'feat/other' };
    if (consumed) {
      await assert.rejects(post(endpoint + 'start', body, admin, old), conflict);
      await post(endpoint + 'requeue', {}, admin);
      await assert.rejects(post(endpoint + 'start', body, admin, old), conflict);
    } else assert.equal((await post(endpoint + 'start', body, admin, old)).task.branch, body.branch);
  });
