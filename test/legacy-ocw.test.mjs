import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { openDev } from '../pack-server/lib/dev.mjs';
import { legacyOcw } from '../pack-server/lib/legacy-ocw.mjs';
import { openAuth } from '../ocw-server/lib/auth.mjs';

const snapshot = () => ({
  updatedAt: Date.now(),
  paused: true,
  currentByExecutor: { main: null, freellmapi: null },
  instances: [],
  waiting: [],
  history: [],
});
const closed = 'OCW_LEGACY_CLOSED',
  waiting = 'OCW_LEGACY_NOT_READY';
test('Откат зависит только от принятого снимка и прекращает доступ при истечении', () => {
  let now = 500;
  assert.equal(legacyOcw({}), null);
  assert.throws(() => legacyOcw({ PACK_OCW_LEGACY_MODE: 'other' }));
  assert.throws(() => legacyOcw({ PACK_OCW_LEGACY_MODE: 'rollback' }));
  const guard = legacyOcw({ PACK_OCW_LEGACY_MODE: 'rollback', PACK_OCW_ROLLBACK_KEY_ID: 'sender' }, () => now);
  const who = { id: 'sender', role: 'worker', via: 'key' };
  const body = { ...snapshot(), updatedAt: now };
  assert.throws(
    () =>
      guard.publish(body, who, {
        put() {
          throw Error('Сбой БД');
        },
      }),
    /Сбой БД/,
  );
  assert.throws(guard.ready, { status: 409 });
  guard.publish(body, who, { put: (b) => b });
  guard.ready();
  now += 120000;
  assert.throws(guard.ready, { status: 409 });
  assert.throws(() => guard.publish(body, who, { put: (b) => b }), { status: 409 });
});

async function start(t, component, env, token) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../' + component + '/server.mjs', import.meta.url))], {
    env: { PATH: process.env.PATH, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  async function stop() {
    if (child.exitCode !== null || child.signalCode) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  t.after(stop);
  let log = '';
  for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
    log += chunk;
    const url = log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (!url) continue;
    child.stdout.resume();
    const request = async (method, path, body, key = token) => {
      const res = await fetch(url + '/dev/' + path, {
        method,
        headers: { authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(2500),
      });
      return { status: res.status, data: await res.json() };
    };
    return { request, stop };
  }
  throw Error('Нет готовности ' + component);
}

test(
  'Прежний Pack → оба закрыты → прямой API → оба закрыты → свежая публикация Pack',
  { timeout: 20000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'panel-fence-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const keys = ['sender', 'other', 'admin', 'player', 'service'].map((id) => ({
      id,
      name: 'same',
      role: id === 'service' ? 'worker' : id === 'player' ? 'player' : 'admin',
      hash: createHash('sha256').update(id).digest('hex'),
    }));
    await writeFile(join(dir, 'keys.json'), JSON.stringify(keys));
    const effects = [];
    const trap = createServer((req, res) => {
      effects.push(req.url);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"paused":true}');
    });
    trap.listen(0, '127.0.0.1');
    await once(trap, 'listening');
    t.after(() => trap.close());
    const port = String(trap.address().port);
    const pack = (mode) =>
      start(
        t,
        'pack-server',
        {
          HOST: '127.0.0.1',
          PORT: '0',
          DATA_DIR: dir,
          REPO_DIR: dir,
          REPO_MANAGED: '0',
          AUTO_BUILD: 'off',
          WORKER_CONTROL_PORT: port,
          WORKER_CONTROL_TOKEN: 'fixture',
          TASK_ADMISSION_KEY_ID: 'service',
          ...(mode && {
            PACK_OCW_LEGACY_MODE: mode,
            PACK_OCW_ROLLBACK_KEY_ID: 'sender',
            OCW_PROXY_BASE: 'http://127.0.0.1:' + port,
          }),
        },
        'admin',
      );
    const directDir = join(dir, 'direct');
    const token = (await openAuth(directDir).add('admin', 'admin', 'test')).key;
    const api = (mode) =>
      start(
        t,
        'ocw-server',
        { OCW_PORT: '0', OCW_DATA_DIR: directDir, WORKER_GRPC_PORT: '0', OCW_PANEL_WRITES: mode },
        token,
      );
    const old = await pack();
    assert.equal((await old.request('PUT', 'worker', snapshot(), 'sender')).status, 200);
    assert.equal((await old.request('POST', 'worker/pause')).status, 200);
    assert.deepEqual(effects, ['/pause']);
    await old.stop();
    const both = await api('closed');
    async function checkBlocked(request, code) {
      for (const [method, path] of [
        ['GET', 'worker'],
        ['GET', 'stats'],
        ['POST', 'worker/pause'],
        ['POST', 'worker/resume'],
        ['POST', 'worker/executors/main/pause'],
        ['PUT', 'worker/queue/' + randomUUID() + '/executor'],
        ['POST', 'worker/opencode-update'],
        ['PUT', 'worker/maintenance'],
        ['POST', 'worker/session'],
        ['GET', 'worker/stream'],
        ['POST', 'session/log'],
        ['POST', 'queue'],
        ['POST', 'tasks/1/requeue'],
        ['POST', 'command'],
        ['POST', 'sse/command'],
        ['POST', '%77orker/%70ause'],
      ]) {
        const result = await request(method, path);
        assert.equal(result.status, 409, path);
        assert.equal(result.data.code, code, path);
      }
      assert.deepEqual(effects, ['/pause']);
    }
    const blocked = await pack('closed');
    await checkBlocked(blocked.request, closed);
    assert.equal((await blocked.request('PUT', 'worker', snapshot(), 'sender')).data.code, closed);
    for (const [method, path] of [
      ['PUT', 'worker'],
      ['POST', 'worker/resume'],
      ['POST', 'worker/executors/main/pause'],
      ['PUT', 'worker/maintenance'],
      ['POST', 'command'],
      ['POST', 'sse/command'],
      ['POST', 'session/log'],
    ])
      assert.equal((await both.request(method, path, {})).data.code, 'OCW_DIRECT_CLOSED', path);
    const { task } = (
      await blocked.request('POST', 'tasks', { title: 'Проверка', status: 'queued', project: 'example' })
    ).data;
    assert.equal((await blocked.request('GET', 'tasks')).data.tasks[0].id, task.id);
    const binding = {
      queueId: randomUUID(),
      generation: task.queueGeneration,
      attempt: 1,
      claimIdentity: randomUUID(),
      project: task.project,
      expectedRev: task.rev,
      executorId: 'main',
      profileId: 'ordinary-free',
      expiresAt: Date.now() + 10000,
      stateVersion: 1,
    };
    assert.equal(
      (
        await blocked.request(
          'POST',
          'tasks/' + task.id + '/start',
          { queueClaim: { id: binding.queueId, generation: binding.generation }, by: 'ocworker' },
          'sender',
        )
      ).data.code,
      closed,
    );
    assert.equal((await blocked.request('POST', 'claims/expire', {})).status, 200);
    assert.equal((await blocked.request('POST', 'tasks/' + task.id + '/notes', { text: 'Заметка' })).status, 201);
    const adapterDir = join(dir, 'adapter');
    const dev = openDev(adapterDir, {
      legacy: legacyOcw({ PACK_OCW_LEGACY_MODE: 'closed' }),
      admissionPrincipal: 'service',
    });
    try {
      const principal = { id: 'service', name: 'Service', role: 'worker', via: 'key' };
      const [, created] = await dev.route(
        'POST',
        ['tasks'],
        new URLSearchParams(),
        { title: 'Проверка', project: 'example', status: 'queued' },
        { ...principal, role: 'admin' },
      );
      const request = { ...binding, expectedRev: created.task.rev, generation: created.task.queueGeneration };
      for (const action of ['start-admitted', 'admitted-receipt']) {
        const [, r] = await dev.route(
          'POST',
          ['tasks', String(created.task.id), action],
          new URLSearchParams(),
          request,
          principal,
        );
        assert.equal(r.startReceipt.claimIdentity, binding.claimIdentity);
      }
    } finally {
      dev.close();
    }
    await both.stop();
    const direct = await api('open');
    assert.equal((await direct.request('PUT', 'worker', snapshot())).status, 200);
    await checkBlocked(blocked.request, closed);
    await direct.stop();
    const again = await api('closed');
    assert.equal((await again.request('PUT', 'worker', snapshot())).data.code, 'OCW_DIRECT_CLOSED');
    await blocked.stop();
    const rollback = await pack('rollback');
    await checkBlocked(rollback.request, waiting);
    assert.equal((await rollback.request('PUT', 'worker', snapshot(), 'other')).status, 403);
    for (const invalid of [
      {},
      { ...snapshot(), updatedAt: 1 },
      { ...snapshot(), workerEpoch: 42 },
      { ...snapshot(), updatedAt: Date.now() + 50000 },
    ])
      assert.equal((await rollback.request('PUT', 'worker', invalid, 'sender')).data.code, waiting);
    assert.equal((await rollback.request('GET', 'worker')).data.code, waiting);
    assert.equal((await rollback.request('PUT', 'worker', snapshot(), 'sender')).status, 200);
    assert.equal((await rollback.request('GET', 'worker')).data.worker.paused, true);
    assert.equal((await rollback.request('POST', 'worker/pause', undefined, 'player')).status, 403);
    assert.equal((await rollback.request('POST', 'worker/pause')).status, 200);
    assert.deepEqual(effects, ['/pause', '/pause']);
    await rollback.stop();
    const restarted = await pack('rollback');
    assert.equal((await restarted.request('GET', 'worker')).data.code, waiting);
  },
);
