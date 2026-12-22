import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

test('pack pinned admission: exact fresh signed identity and queued revision, atomically', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'tfc-admission-'));
  const keys = [
    ['writer', 'admin'],
    ['other-worker', 'admin'],
    ['same-display', 'admin', 'writer'],
    ['worker', 'worker'],
    ['admin', 'admin'],
    ['player', 'player'],
  ].map(([name, role, displayName]) => ({
    id: name,
    name: displayName ?? name,
    role,
    hash: createHash('sha256').update(`fixture-${name}`).digest('hex'),
  }));
  await writeFile(path.join(temp, 'keys.json'), JSON.stringify(keys));
  const portReservation = createServer().listen(0, '127.0.0.1');
  await once(portReservation, 'listening');
  const port = portReservation.address().port;
  await new Promise((resolve) => portReservation.close(resolve));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../pack-server/server.mjs', import.meta.url))], {
    env: {
      PATH: process.env.PATH,
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: temp,
      REPO_DIR: temp,
      REPO_MANAGED: '0',
      AUTO_BUILD: 'off',
    },
    stdio: 'ignore',
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    await rm(temp, { recursive: true, force: true });
  });
  async function send(method, endpoint, body, who = 'writer') {
    const response = await fetch(`http://127.0.0.1:${port}/dev/${endpoint}`, {
      method,
      signal: AbortSignal.timeout(2000),
      headers: {
        Authorization: `Bearer fixture-${who}`,
        'Content-Type': 'application/json',
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: response.status, ...(await response.json()) };
  }
  // При параллельном старте фикстур не переходим к записи до готовности локального Pack.
  const deadline = performance.now() + 10_000;
  for (;;) {
    if ((await send('GET', 'tasks').catch(() => null))?.status === 200) break;
    assert.equal(child.exitCode, null, 'pack server exited before fixture was ready');
    assert.equal(child.signalCode, null, 'pack server stopped before fixture was ready');
    assert.ok(performance.now() < deadline, 'Локальный Pack не подтвердил готовность за 10 секунд');
    await sleep(50);
  }
  async function create(title, status = 'queued') {
    const res = await send('POST', 'tasks', { title, project: 'fixture-docs', status }, 'admin');
    assert.equal(res.status, 201, res.error);
    return res.task;
  }
  const task = await create('Docs review');
  const queueId = randomUUID();
  const entry = {
    devId: task.id,
    queueId,
    project: task.project,
    queueGeneration: task.queueGeneration,
    queueAssignmentRev: 0,
    requestedExecutorId: 'shared',
  };
  const publish = (next, who, selector = 'waiting') =>
    send(
      'PUT',
      'worker',
      selector === 'waiting' ? { waiting: [next] } : { currentByExecutor: { freellmapi: next } },
      who,
    );
  const start = (body, who) => send('POST', `tasks/${task.id}/start`, body, who);
  const claim = {
    id: queueId,
    generation: task.queueGeneration,
    admission: { devId: task.id, project: task.project, rev: task.rev },
  };
  const body = {
    artifactOnlyAdmission: true,
    queueClaim: claim,
    by: 'ocworker',
    note: 'fixture admission success',
  };
  const assertQueuedUntouched = async () => {
    const res = await send('GET', `tasks/${task.id}`);
    assert.equal(res.task.status, 'queued');
    assert.equal(res.task.rev, task.rev);
    assert.ok(!res.notes?.some((note) => note.text === body.note));
  };
  assert.equal((await start(body)).status, 409, 'must have signed snapshot');
  assert.equal((await publish(entry, 'other-worker')).status, 200);
  assert.equal((await start(body)).status, 409, 'another key may not lend its signed snapshot');
  assert.equal((await publish({ ...entry, project: 'wrong-project' })).status, 200);
  assert.equal((await start(body)).status, 409);
  assert.equal((await publish({ ...entry, queueGeneration: task.queueGeneration + 1 })).status, 200);
  assert.equal((await start(body)).status, 409);
  assert.equal((await publish(entry, 'writer', 'active')).status, 200);
  assert.equal((await start(body, 'player')).status, 403);
  assert.equal((await start(body, 'worker')).status, 403);
  assert.equal((await start({ ...body, by: 'someone-else' })).status, 403);
  assert.equal((await start({ ...body, takeover: true })).status, 400);
  assert.equal((await start({ ...body, artifactOnlyAdmission: false })).status, 400);
  assert.equal((await start({ queueClaim: claim, by: 'ocworker' })).status, 400);
  assert.equal(
    (
      await start({
        ...body,
        queueClaim: { id: queueId, generation: task.queueGeneration },
      })
    ).status,
    400,
  );
  assert.equal((await start({ ...body, queueClaim: { ...claim, id: randomUUID() } })).status, 409);
  assert.equal(
    (
      await start({
        ...body,
        queueClaim: { ...claim, generation: task.queueGeneration + 1 },
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await start({
        ...body,
        queueClaim: {
          ...claim,
          admission: { ...claim.admission, devId: task.id + 100 },
        },
      })
    ).status,
    409,
  );
  await assertQueuedUntouched();

  // Match a previously approved revision and change the authoritative description before claim.
  const edited = await send('PATCH', `tasks/${task.id}`, { body: 'Edited later', baseRev: task.rev }, 'admin');
  assert.equal(edited.status, 200, edited.error);
  assert.equal((await start(body)).status, 409);
  const newer = {
    ...body,
    queueClaim: {
      ...claim,
      admission: { ...claim.admission, rev: edited.task.rev },
    },
  };
  const simultaneous = await Promise.all([start(newer), start(newer)]);
  assert.deepEqual(simultaneous.map((res) => res.status).sort(), [200, 409]);
  const final = await send('GET', `tasks/${task.id}`);
  assert.equal(final.task.status, 'doing');
  assert.equal(final.task.assignee, 'ocworker');
  assert.equal(final.task.rev, edited.task.rev + 1);
  assert.equal((await start(newer)).status, 409, 'already doing must not fall through to legacy start');

  const legacy = await create('Unchanged legacy path');
  const legacyId = randomUUID();
  assert.equal((await publish({ queueId: legacyId, devId: legacy.id })).status, 200);
  const legacyStart = await send('POST', `tasks/${legacy.id}/start`, {
    by: 'ocworker',
    queueClaim: { id: legacyId, generation: legacy.queueGeneration },
  });
  assert.equal(legacyStart.status, 200, legacyStart.error);

  await t.test('protected exact receipt: atomic duplicate, wrong principal, and stale revision', async () => {
    const row = await create('Worker start receipt');
    const exact = {
      id: randomUUID(),
      generation: row.queueGeneration,
      attempt: 6,
      claimIdentity: randomUUID(),
    };
    const endpoint = `tasks/${row.id}/start-receipt?claimIdentity=${exact.claimIdentity}`;
    const claimNow = (queueClaim) =>
      send('POST', `tasks/${row.id}/start`, {
        by: 'ocworker',
        queueClaim,
        branch: 'feat/exact-receipt',
        note: 'unique receipt fixture',
      });
    assert.equal((await send('GET', endpoint)).status, 404);
    const snapshotEntry = {
      devId: row.id,
      queueId: exact.id,
      project: row.project,
      queueGeneration: row.queueGeneration,
    };
    assert.equal((await publish(snapshotEntry)).status, 200);
    assert.equal(
      (
        await send(
          'POST',
          `tasks/${row.id}/start`,
          {
            by: 'ocworker',
            queueClaim: exact,
            branch: 'feat/exact-receipt',
          },
          'same-display',
        )
      ).status,
      409,
    );
    const results = await Promise.all([claimNow(exact), claimNow(exact)]);
    assert.deepEqual(
      results.map((r) => r.status),
      [200, 200],
    );
    const read = await send('GET', endpoint);
    assert.equal(read.status, 200);
    assert.equal(read.startReceipt.claimIdentity, exact.claimIdentity);
    assert.equal(read.startReceipt.attempt, 6);
    assert.equal(read.startReceipt.committedRev, row.rev + 1);
    assert.equal((await send('GET', endpoint, null, 'same-display')).status, 404);
    assert.equal((await send('GET', endpoint, null, 'player')).status, 403);
    assert.equal((await claimNow({ ...exact, attempt: 7 })).status, 409);
    const card = await send('GET', `tasks/${row.id}`);
    assert.equal(card.notes.filter((n) => n.text === 'unique receipt fixture').length, 1);
    const edit = await send(
      'PATCH',
      `tasks/${row.id}`,
      { baseRev: card.task.rev, title: 'Modified receipt task' },
      'admin',
    );
    assert.equal(edit.status, 200);
    assert.equal((await send('GET', endpoint)).status, 404);
  });

  await t.test(
    'ordinary execution binds common-pool admission to exact signed current slot and protected profile',
    async () => {
      const ordinary = await create('Ordinary common-pool task');
      const base = {
        devId: ordinary.id,
        queueId: randomUUID(),
        project: ordinary.project,
        queueGeneration: ordinary.queueGeneration,
        trackerRev: ordinary.rev,
        executionProfileId: 'ordinary-local-code-v1',
      };
      const main = { ...base, executorId: 'main' };
      const free = { ...base, executorId: 'freellmapi' };
      const publishOrdinary = (map, publisher) => send('PUT', 'worker', { currentByExecutor: map }, publisher);
      const ordinaryBody = (executorId) => ({
        executorAdmission: true,
        by: 'ocworker',
        branch: 'feat/fixture-ordinary',
        queueClaim: {
          id: base.queueId,
          generation: base.queueGeneration,
          admission: {
            devId: base.devId,
            project: base.project,
            rev: base.trackerRev,
            executorId,
            profileId: base.executionProfileId,
          },
        },
      });
      const mainBody = ordinaryBody('main');
      const freeBody = ordinaryBody('freellmapi');
      const claimOrdinary = (input, actor) => send('POST', `tasks/${ordinary.id}/start`, input, actor);
      assert.equal((await publishOrdinary({ main }, 'same-display')).status, 200);
      assert.equal((await claimOrdinary(mainBody)).status, 409, 'same display name is not the same key');
      assert.equal((await publishOrdinary({ main })).status, 200);
      assert.equal((await claimOrdinary(mainBody, 'worker')).status, 403);
      assert.equal((await claimOrdinary(mainBody, 'player')).status, 403);
      assert.equal((await claimOrdinary(freeBody)).status, 409, 'another compatible executor is not selected');
      assert.equal((await claimOrdinary({ ...mainBody, artifactOnlyAdmission: true })).status, 400);
      assert.equal((await claimOrdinary({ ...mainBody, executorAdmission: false })).status, 400);
      assert.equal((await claimOrdinary({ ...mainBody, takeover: true })).status, 400);
      assert.equal(
        (
          await claimOrdinary({
            ...mainBody,
            queueClaim: {
              ...mainBody.queueClaim,
              admission: { ...mainBody.queueClaim.admission, profileId: 'wrong-profile' },
            },
          })
        ).status,
        409,
      );
      assert.equal((await publishOrdinary({ main: { ...main, trackerRev: main.trackerRev + 1 } })).status, 200);
      assert.equal((await claimOrdinary(mainBody)).status, 409, 'signed slot must carry the exact tracker revision');
      assert.equal((await publish({ ...free, queueAssignmentRev: 4, requestedExecutorId: 'shared' })).status, 200);
      assert.equal((await claimOrdinary(freeBody)).status, 409, 'waiting row is not a trusted selected executor');
      assert.equal((await publishOrdinary({ main, freellmapi: free })).status, 200);
      assert.equal((await claimOrdinary(freeBody)).status, 409, 'a duplicate reservation in two slots fails closed');
      assert.equal((await publishOrdinary({ freellmapi: free })).status, 200);
      const sqlite = new DatabaseSync(path.join(temp, 'dev.db'));
      try {
        sqlite
          .prepare('update worker_snapshot set updated_at = ?, claim_received_at = ?')
          .run(Date.now() - 130_000, Date.now() - 130_000);
      } finally {
        sqlite.close();
      }
      assert.equal((await send('PUT', 'worker/maintenance', { status: 'maintenance' }, 'admin')).status, 200);
      assert.equal(
        (await claimOrdinary(freeBody)).status,
        409,
        'maintenance cannot refresh previously received authority',
      );
      assert.equal((await publishOrdinary({ freellmapi: free })).status, 200);
      const results = await Promise.all([claimOrdinary(freeBody), claimOrdinary(freeBody), claimOrdinary(mainBody)]);
      assert.deepEqual(results.map((res) => res.status).sort(), [200, 409, 409]);
      const success = results.find((res) => res.status === 200);
      assert.equal(success.task.status, 'doing');
      assert.equal(success.task.branch, 'feat/fixture-ordinary');
      assert.equal(success.task.rev, ordinary.rev + 1);
      const parallel = await Promise.all([create('Ordinary main workload'), create('Ordinary Free workload')]);
      const exactParallel = parallel.map((card, i) => ({
        devId: card.id,
        queueId: randomUUID(),
        queueGeneration: card.queueGeneration,
        project: card.project,
        trackerRev: card.rev,
        executorId: i === 0 ? 'main' : 'freellmapi',
        executionProfileId: base.executionProfileId,
      }));
      assert.equal((await publishOrdinary({ main: exactParallel[0], freellmapi: exactParallel[1] })).status, 200);
      const started = await Promise.all(
        exactParallel.map((current) =>
          send('POST', `tasks/${current.devId}/start`, {
            executorAdmission: true,
            by: 'ocworker',
            queueClaim: {
              id: current.queueId,
              generation: current.queueGeneration,
              admission: {
                devId: current.devId,
                project: current.project,
                rev: current.trackerRev,
                executorId: current.executorId,
                profileId: current.executionProfileId,
              },
            },
          }),
        ),
      );
      assert.deepEqual(
        started.map((res) => res.status),
        [200, 200],
        'distinct queued cards can use the two ordinary slots',
      );
      const publicSnapshot = (await send('GET', 'worker')).worker;
      assert.equal(publicSnapshot.publishedBy, 'writer');
      assert.equal(publicSnapshot.claim_author_id, undefined);
      assert.equal(publicSnapshot.claim_received_at, undefined);
    },
  );
});
