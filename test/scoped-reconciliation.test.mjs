import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openDev } from '../pack-server/lib/dev.mjs';
import { SCOPED_HEADER } from '../pack-server/lib/scoped-reconciliation.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const ordinary = {
  id: 'fixture-worker',
  name: 'fixture-worker',
  role: 'worker',
  via: 'key',
};
const admin = {
  id: 'fixture-admin',
  name: 'fixture-admin',
  role: 'admin',
  via: 'key',
};
const otherWorker = { id: 'other-worker', name: ordinary.name, role: 'worker', via: 'key' };
const controller = 'tfcr_' + 'c'.repeat(43);
const verifier = 'tfcr_' + 'v'.repeat(43);
const emptyLanes = {
  currentByExecutor: { main: null, freellmapi: null },
  waiting: [],
};

test('real Pack process: exact terminal release once, scoped ingress, no ordinary snapshot writes', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'scoped-reconciliation-'));
  let child;
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolve) => {
      child.once('exit', resolve);
      child.kill();
    });
  }
  t.after(async () => {
    await stop();
    await rm(temp, { recursive: true, force: true });
  });
  const seed = openDev(temp);
  const scope = {
    project: 'fixture-site',
    queueId: randomUUID(),
    attempt: 1,
    claimIdentity: randomUUID(),
    executorId: 'main',
    profileId: 'ordinary-fixture',
  };
  const makeTask = async (title) => {
    const [, value] = await seed.route(
      'POST',
      ['tasks'],
      new URLSearchParams(),
      {
        title,
        project: scope.project,
        status: 'queued',
        checklist: ['Do not check'],
      },
      admin,
    );
    return value.task;
  };
  const target = await makeTask('fixed canary');
  const unrelated = await makeTask('unrelated canary');
  Object.assign(scope, {
    devId: target.id,
    generation: target.queueGeneration,
    baseRev: target.rev,
  });
  seed.close();
  await writeFile(
    join(temp, 'keys.json'),
    JSON.stringify([ordinary, admin, otherWorker].map(({ id, name, role }) => ({ id, name, role, hash: hash(id) }))),
  );
  const opt = {
    scope,
    controllerSha256: hash(controller),
    verifierSha256: hash(verifier),
    ordinaryPublisherId: ordinary.id,
    ordinaryPublisherName: ordinary.name,
    expiresAt: Date.now() + 120_000,
  };
  const filename = join(temp, 'scope.json');
  const config = async (changes = {}) =>
    writeFile(filename, JSON.stringify({ ...opt, ...changes }), {
      mode: 0o600,
    });
  await config();

  async function launch(enabled = true) {
    // Let the actual Pack process bind the port. Reserving then closing an ephemeral
    // listener races parallel CI fixtures; /health alone can answer from another Pack.
    child = spawn(process.execPath, [fileURLToPath(new URL('../pack-server/server.mjs', import.meta.url))], {
      env: {
        PATH: process.env.PATH,
        HOME: temp,
        DATA_DIR: temp,
        REPO_DIR: temp,
        REPO_MANAGED: '0',
        AUTO_BUILD: 'off',
        HOST: '127.0.0.1',
        PORT: '0',
        ...(enabled && { DEV_RECONCILIATION_SCOPE_FILE: filename }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const launched = child;
    let stdout = '';
    launched.stdout.setEncoding('utf8').on('data', (data) => {
      stdout += data;
    });
    let logs = '';
    child.stderr.setEncoding('utf8').on('data', (data) => {
      logs += data;
    });
    for (let i = 0; i < 334; i++) {
      if (launched.exitCode !== null || launched.signalCode !== null) assert.fail(stdout + logs);
      const startup = /(?:^|\n)Сервер сборки: (http:\/\/127\.0\.0\.1:[1-9]\d{0,4}), данные — ([^,\n]+),/.exec(stdout);
      if (startup) {
        const [, base, actualDirectory] = startup;
        assert.equal(actualDirectory, temp);
        assert.equal((await fetch(base + '/health')).status, 200);
        return async (method, path, body, key = null, extra = {}) => {
          assert.equal(child, launched, 'Wrong Pack launch');
          assert.equal(launched.exitCode, null, stdout + logs);
          assert.equal(launched.signalCode, null, stdout + logs);
          const headers = { 'content-type': 'application/json', ...extra };
          if (key?.startsWith('tfcr_')) headers[SCOPED_HEADER] = 'Bearer ' + key;
          else if (key) headers.authorization = 'Bearer ' + key;
          const r = await fetch(base + '/dev/' + path, {
            method,
            headers,
            body: body && JSON.stringify(body),
          });
          return { status: r.status, body: await r.json() };
        };
      }
      await sleep(30);
    }
    assert.fail('Pack did not start: ' + stdout + logs);
  }

  let call = await launch();
  const uiQuery = 'tasks?status=queued&order=queue';
  const queuePoll = uiQuery + '&ocwQueuePoll=1';
  async function listed(path, who) {
    const reply = await call('GET', path, null, who.id);
    assert.equal(reply.status, 200);
    return reply.body.tasks.map((t) => t.id);
  }
  assert.deepEqual(await listed(queuePoll, ordinary), [unrelated.id]);
  assert.deepEqual(await listed(uiQuery, ordinary), [target.id, unrelated.id]);
  assert.deepEqual(await listed(queuePoll, otherWorker), [target.id, unrelated.id]); // Одинаковое имя, другой ID.
  assert.deepEqual(await listed(uiQuery, admin), [target.id, unrelated.id]);
  assert.deepEqual(await listed(queuePoll, admin), [target.id, unrelated.id]);
  for (const suffix of ['&ocwQueuePoll=1', '&status=queued', '&limit=1'])
    assert.equal((await call('GET', queuePoll + suffix, null, ordinary.id)).status, 400);
  assert.equal((await call('GET', uiQuery + '&ocwQueuePoll=0', null, ordinary.id)).status, 400);
  const task = `tasks/${scope.devId}`;
  const cap = 'worker/reconciliation-capability';
  const branch = 'feat/one-card';
  const start = {
    branch,
    executorId: scope.executorId,
    profileId: scope.profileId,
    baseRev: scope.baseRev,
    queueClaim: {
      id: scope.queueId,
      generation: scope.generation,
      attempt: scope.attempt,
      claimIdentity: scope.claimIdentity,
    },
  };
  const startRoute = task + '/reconcile-start-ordered';
  const fenceRoute = task + '/reconciliation-fence?claimIdentity=' + scope.claimIdentity;
  assert.equal((await call('GET', cap)).status, 401);
  assert.equal((await call('GET', cap, null, ordinary.id)).status, 403);
  assert.equal(
    (
      await call('GET', cap, null, controller, {
        authorization: 'Bearer ' + ordinary.id,
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await call('GET', cap, null, null, {
        authorization: 'Bearer ' + controller,
      })
    ).status,
    403,
  );
  assert.equal((await call('GET', 'tasks', null, controller)).status, 404);
  assert.equal((await call('POST', task + '/start', { branch }, admin.id)).status, 409);
  assert.equal((await call('POST', task + '/claim', { by: 'another executor' }, admin.id)).status, 409);
  assert.equal((await call('POST', task + '/start', { branch }, controller)).status, 404);
  assert.equal((await call('POST', `tasks/${unrelated.id}/reconcile-start-ordered`, start, controller)).status, 404);
  assert.equal((await call('POST', startRoute, start, controller)).status, 409); // No ordinary fresh snapshot.
  assert.equal((await call('PUT', 'worker', emptyLanes, admin.id)).status, 200);
  assert.equal((await call('POST', startRoute, start, controller)).status, 409); // Wrong publisher.
  const competing = {
    ...emptyLanes,
    waiting: [{ devId: scope.devId, queueId: scope.queueId }],
  };
  assert.equal((await call('PUT', 'worker', competing, ordinary.id)).status, 200);
  assert.equal((await call('POST', startRoute, start, controller)).status, 409);
  assert.equal((await call('PUT', 'worker', emptyLanes, controller)).status, 404);
  assert.equal((await call('PUT', 'worker', emptyLanes, ordinary.id)).status, 200);
  assert.equal((await call('POST', startRoute, { ...start, baseRev: start.baseRev + 1 }, controller)).status, 409);
  assert.equal(
    (
      await call(
        'POST',
        startRoute,
        {
          ...start,
          queueClaim: { ...start.queueClaim, claimIdentity: randomUUID() },
        },
        controller,
      )
    ).status,
    409,
  );
  // Имитируем старую запись: публичная запись уже запрещает такое сочетание статуса и флага.
  const legacy = new DatabaseSync(join(temp, 'dev.db'));
  try {
    const setAllowed = legacy.prepare('UPDATE tasks SET worker_may_take = ? WHERE id = ?');
    setAllowed.run(0, scope.devId);
    const denied = await call('POST', startRoute, start, controller);
    assert.equal(denied.status, 409);
    assert.match(denied.body.error, /Воркеру запрещено брать/);
    const untouched = await call('GET', task, null, admin.id);
    assert.equal(untouched.body.task.status, 'queued');
    assert.equal(untouched.body.task.rev, scope.baseRev);
    assert.equal(
      (await call('GET', task + '/start-receipt?claimIdentity=' + scope.claimIdentity, null, controller)).status,
      404,
    );
    setAllowed.run(1, scope.devId);
  } finally {
    legacy.close();
  }
  const unrelatedBefore = await call('GET', `tasks/${unrelated.id}`, null, admin.id);
  assert.equal((await call('GET', cap, null, controller)).body.reconciliation.version, 2);
  const started = await call('POST', startRoute, start, controller);
  assert.equal(started.status, 200, JSON.stringify(started));
  assert.equal(
    (await call('GET', task + '/start-receipt?claimIdentity=' + scope.claimIdentity, null, controller)).body
      .startReceipt.committedRev,
    scope.baseRev + 1,
  );
  const { fence } = (await call('GET', fenceRoute, null, controller)).body;
  assert.match(fence, /^[a-f0-9]{64}$/);
  const intent = {
    fence,
    completionId: randomUUID(),
    claimIdentity: scope.claimIdentity,
    queueId: scope.queueId,
    generation: scope.generation,
    attempt: scope.attempt,
    baseRev: scope.baseRev + 1,
  };
  const proof = {
    ...intent,
    devId: scope.devId,
    kind: 'definitive-failure-confirmed-no-effect',
  };
  const proofRoute = task + '/reconciliation-release-proof';
  const armRoute = task + '/reconciliation-arm';
  const deliverRoute = task + '/reconcile-attempt-ordered';
  assert.equal((await call('POST', proofRoute, proof, controller)).status, 404);
  assert.equal((await call('POST', deliverRoute, intent, verifier)).status, 403);
  assert.equal((await call('POST', proofRoute, { ...proof, generation: proof.generation + 1 }, verifier)).status, 409);
  assert.equal((await call('POST', proofRoute, { ...proof, fence: 'a'.repeat(64) }, verifier)).status, 409);
  assert.equal((await call('POST', armRoute, intent, controller)).body.control.state, 'armed');
  assert.equal((await call('POST', deliverRoute, intent, controller)).status, 409); // No proof.
  assert.equal((await call('POST', proofRoute, proof, verifier)).status, 201);
  assert.equal((await call('POST', proofRoute, proof, verifier)).status, 200);
  assert.equal((await call('POST', proofRoute, { ...proof, completionId: randomUUID() }, verifier)).status, 409);
  // Даже точное отдельное доказательство не даёт права перейти по снимку до запуска.
  assert.equal((await call('POST', deliverRoute, intent, controller)).status, 409);
  await sleep(5);
  assert.equal((await call('PUT', 'worker', emptyLanes, admin.id)).status, 200);
  assert.equal((await call('POST', deliverRoute, intent, controller)).status, 409);
  assert.equal((await call('PUT', 'worker', competing, ordinary.id)).status, 200);
  assert.equal((await call('POST', deliverRoute, intent, controller)).status, 409);
  assert.equal((await call('PUT', 'worker', emptyLanes, ordinary.id)).status, 200);
  const before = await call('GET', 'worker', null, admin.id);
  await stop();
  call = await launch();
  const done = await call('POST', deliverRoute, intent, controller);
  assert.equal(done.status, 200, JSON.stringify(done));
  assert.equal(done.body.receipt.status, 'todo');
  assert.deepEqual(await call('POST', deliverRoute, intent, controller), done);
  assert.deepEqual(
    await call('GET', task + '/reconcile-receipt?completionId=' + intent.completionId, null, controller),
    done,
  );
  const view = await call('GET', task + '?notes=1', null, admin.id);
  assert.equal(view.body.task.status, 'todo');
  assert.equal(view.body.task.assignee, null);
  assert.equal(view.body.notes.filter((n) => n.text === 'doing → todo').length, 1);
  assert.deepEqual(await call('GET', 'worker', null, admin.id), before);
  assert.deepEqual(await call('GET', `tasks/${unrelated.id}`, null, admin.id), unrelatedBefore);
  const newer = await call('POST', task + '/requeue', {}, admin.id);
  assert.equal(newer.status, 200);
  assert.notEqual(newer.body.task.queueGeneration, scope.generation);
  assert.equal((await call('POST', startRoute, start, controller)).status, 409);
  assert.deepEqual(await call('POST', deliverRoute, intent, controller), done);
  assert.equal((await call('GET', task, null, admin.id)).body.task.status, 'queued');
  assert.deepEqual(await listed(queuePoll, ordinary), [unrelated.id]);
  assert.deepEqual(await listed(uiQuery, admin), [unrelated.id, target.id]);
  await stop();
  await config({ expiresAt: Date.now() - 10 });
  call = await launch();
  assert.equal((await call('GET', cap, null, controller)).status, 404);
  assert.equal((await call('POST', task + '/start', { branch }, admin.id)).status, 409);
  assert.equal((await call('POST', task + '/claim', { by: 'another executor' }, admin.id)).status, 409);
  assert.equal((await call('GET', task, null, admin.id)).body.task.status, 'queued');
  assert.deepEqual(await listed(queuePoll, ordinary), [unrelated.id]);
  assert.deepEqual(await listed(uiQuery, admin), [unrelated.id, target.id]);
  await stop();
  call = await launch(false);
  assert.equal((await call('GET', task, null, admin.id)).body.task.status, 'queued');
  assert.deepEqual(await listed(queuePoll, ordinary), [unrelated.id, target.id]);
  assert.deepEqual(await listed(queuePoll + '&ocwQueuePoll=1', ordinary), [unrelated.id, target.id]);
  assert.equal((await call('GET', cap, null, controller)).status, 404);
  assert.equal((await call('GET', cap, null, ordinary.id)).status, 404);

  // Изменение владельцем допуска после фиксации ревизии не разрешает старый старт.
  const second = {
    ...scope,
    devId: unrelated.id,
    queueId: randomUUID(),
    claimIdentity: randomUUID(),
    generation: unrelated.queueGeneration,
    baseRev: unrelated.rev,
  };
  await stop();
  await config({ scope: second });
  call = await launch();
  const secondPath = 'tasks/' + second.devId;
  assert.equal((await call('PUT', 'worker', emptyLanes, ordinary.id)).status, 200);
  const disallowed = await call(
    'PATCH',
    secondPath,
    {
      status: 'todo',
      workerMayTake: false,
      baseRev: second.baseRev,
    },
    admin.id,
  );
  assert.equal(disallowed.status, 200);
  assert.ok(disallowed.body.task.rev > second.baseRev);
  const secondStart = {
    ...start,
    baseRev: second.baseRev,
    queueClaim: {
      id: second.queueId,
      generation: second.generation,
      attempt: second.attempt,
      claimIdentity: second.claimIdentity,
    },
  };
  assert.equal((await call('POST', secondPath + '/reconcile-start-ordered', secondStart, controller)).status, 409);
  const held = await call('GET', secondPath, null, admin.id);
  assert.equal(held.body.task.status, 'todo');
  assert.equal(held.body.task.workerMayTake, false);
  assert.equal(held.body.task.rev, disallowed.body.task.rev);
});
