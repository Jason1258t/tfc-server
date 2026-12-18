import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

test('pack artifact-only admission: exact fresh signed identity and queued revision, atomically', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'tfc-admission-'));
  const keys = [
    ['writer', 'admin'],
    ['other-worker', 'admin'],
    ['worker', 'worker'],
    ['admin', 'admin'],
    ['player', 'player'],
  ].map(([name, role]) => ({
    id: name,
    name,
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
  for (let i = 0; i < 50; i++) {
    if ((await send('GET', 'tasks').catch(() => null))?.status === 200) break;
    assert.equal(child.exitCode, null, 'pack server exited before fixture was ready');
    await sleep(20);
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
});
