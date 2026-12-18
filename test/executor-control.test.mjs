import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openWorkerSnapshot } from '../pack-server/lib/dev-worker.mjs';
import { openStore } from '../ocw-server/lib/store.mjs';

const listen = async (server) => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
};

test('pack server routes scoped executor commands before compatibility proxy and checks actual auth', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'tfc-executors-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const keys = ['admin', 'player', 'worker'].map((role) => ({
    id: role,
    role,
    name: role,
    hash: createHash('sha256').update(`fixture-${role}`).digest('hex'),
  }));
  await writeFile(path.join(temp, 'keys.json'), JSON.stringify(keys));
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pub = publicKey.export({ type: 'spki', format: 'pem' });
  await writeFile(
    path.join(temp, 'preload.mjs'),
    `globalThis.fetch = async (url) => {
      if (String(url) === 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com')
        return Response.json({fixture: ${JSON.stringify(pub)}});
      throw Error('unapproved network request in fixture');
    };`,
  );
  const encode = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  function jwt(custom) {
    const input = `${encode({ alg: 'RS256', kid: 'fixture' })}.${encode({
      aud: 'local-fixture',
      iss: 'https://securetoken.google.com/local-fixture',
      sub: 'local',
      exp: Math.floor(Date.now() / 1000) + 60,
      ...custom,
    })}`;
    return `${input}.${sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
  }
  const relayed = [];
  const worker = http.createServer((req, res) => {
    relayed.push([req.method, req.url, req.headers.authorization, req.headers['content-length']]);
    const [, , id, action] = req.url.split('/');
    res.writeHead({ unknown: 404, busy: 409, broken: 503 }[id] ?? 200);
    res.end(
      JSON.stringify({
        executorId: id === 'bad-response' ? 'other' : id,
        paused: action === 'pause',
        error: 'private upstream detail',
      }),
    );
  });
  const workerPort = await listen(worker);
  t.after(() => worker.close());
  const compatibility = [];
  const proxy = http.createServer((req, res) => {
    compatibility.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"legacy":true}');
  });
  const proxyPort = await listen(proxy);
  t.after(() => proxy.close());
  const reservation = http.createServer();
  const serverPort = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  const server = spawn(
    process.execPath,
    ['--import', path.join(temp, 'preload.mjs'), fileURLToPath(new URL('../pack-server/server.mjs', import.meta.url))],
    {
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(serverPort),
        DATA_DIR: temp,
        REPO_DIR: temp,
        REPO_MANAGED: '0',
        AUTO_BUILD: 'off',
        FIREBASE_PROJECT_ID: 'local-fixture',
        APP_CHECK_PROJECT_NUMBER: '',
        WORKER_CONTROL_HOST: '127.0.0.1',
        WORKER_CONTROL_PORT: String(workerPort),
        WORKER_CONTROL_TOKEN: 'server-owned-fixture',
        OCW_PROXY_BASE: `http://127.0.0.1:${proxyPort}`,
      },
      stdio: 'ignore',
    },
  );
  t.after(() => server.kill());
  function send(pathname, { token = 'fixture-admin', method = 'POST', body, authorization } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: serverPort,
          path: pathname,
          method,
          headers: {
            ...(token ? { Authorization: authorization ?? `Bearer ${token}` } : {}),
            ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}),
          },
        },
        (res) => {
          let chunks = '';
          res.on('data', (chunk) => {
            chunks += chunk;
          });
          res.on('end', () => resolve([res.statusCode, JSON.parse(chunks)]));
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  }
  for (let i = 0; ; i++) {
    try {
      assert.equal((await send('/health', { method: 'GET' }))[0], 200);
      break;
    } catch (e) {
      if (e.code !== 'ECONNREFUSED' || i === 100) throw e;
      await sleep(20);
    }
  }
  const command = '/dev/worker/executors/stand-1/pause';
  assert.equal((await send(command, { token: null }))[0], 401);
  assert.equal((await send(command, { token: 'fixture-player' }))[0], 403);
  assert.equal((await send(command, { token: 'fixture-worker' }))[0], 403);
  assert.equal((await send(command, { token: jwt({ role: 'admin' }) }))[0], 403);
  assert.equal((await send(command, { token: jwt({ role: 'player', player: true }) }))[0], 403);
  const proper = jwt({ role: 'admin', player: true });
  assert.equal((await send(command, { token: proper.replace(/\.[^.]+$/, '.not-signed') }))[0], 401);
  assert.equal((await send(command, { token: jwt({ role: 'admin', player: true, aud: 'other' }) }))[0], 401);
  for (const bad of [
    command + '/extra',
    command + '/',
    command + '?provider=main',
    '/dev/worker/executors/../pause',
    '/dev/worker/./executors/../pause',
    '/dev/other/../worker/executors/%2e%2e/pause',
    '/dev/worker/executors/%2e%2e/pause',
    '/dev/worker/executors/%2f/pause',
    '/dev/worker/executors/%252f/pause',
    '/dev/worker/executors/.test/pause',
    '/dev/worker/executors/-test/pause',
    '/dev/worker/exec%75tors/stand-1/pause',
    '/dev/worker/executors/stand-1/global',
    '/dev//worker/executors/stand-1/pause',
  ])
    assert.ok([400, 404].includes((await send(bad))[0]), bad);
  assert.equal((await send(command, { body: '{"executorId":"other"}' }))[0], 400);
  assert.equal((await send(command, { method: 'GET' }))[0], 404);
  assert.deepEqual(relayed, []);
  assert.deepEqual(compatibility, []);
  assert.deepEqual(await send(command), [200, { ok: true, executorId: 'stand-1', paused: true }]);
  assert.deepEqual(await send('/dev/worker/executors/stand-1/resume', { token: proper }), [
    200,
    { ok: true, executorId: 'stand-1', paused: false },
  ]);
  assert.deepEqual(relayed, [
    ['POST', '/executors/stand-1/pause', 'Bearer server-owned-fixture', '0'],
    ['POST', '/executors/stand-1/resume', 'Bearer server-owned-fixture', '0'],
  ]);
  for (const [id, status] of [
    ['unknown', 404],
    ['busy', 409],
    ['broken', 503],
    ['bad-response', 503],
  ]) {
    const [code, response] = await send(`/dev/worker/executors/${id}/pause`);
    assert.equal(code, status);
    assert.ok(!JSON.stringify(response).includes('private upstream detail'));
  }
  assert.deepEqual(compatibility, []);
  assert.deepEqual(await send('/dev/worker/pause'), [200, { legacy: true }]);
  assert.deepEqual(compatibility, ['/dev/worker/pause']);
});

test('both snapshot stores retain bounded executor state and legacy behavior', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'tfc-executor-snapshot-'));
  const pack = new DatabaseSync(':memory:');
  const ocw = openStore(temp);
  try {
    const id = 'x'.repeat(64);
    const current = { devId: 7, progress: { plan: { steps: [{ text: 'keep', arbitrary: { hidden: true } }] } } };
    const instance = {
      id,
      name: 'fixture',
      role: 'test',
      provider: 'fixture',
      status: 'idle',
      current: null,
      queueLen: 0,
    };
    const owner = { name: 'fixture' };
    for (const store of [openWorkerSnapshot(pack), ocw.snapshot]) {
      const result = store.put(
        {
          current,
          currentByExecutor: { [id]: current, 'invalid/id': current },
          waiting: [{ devId: 8, executorId: id, eligibleExecutorIds: [id] }, { devId: 0 }],
          history: [{ devId: 9, executorId: id }],
          instances: [
            { ...instance, paused: false },
            { ...instance, id: 'legacy', paused: 'invalid' },
          ],
          capabilities: { executorControl: true },
          unrelated: { a: { b: { c: { d: { e: 42 } } } } },
        },
        owner,
      );
      assert.deepEqual(store.get(), result);
      assert.deepEqual(result.current, { devId: 7, progress: { plan: { steps: [null] } } });
      assert.deepEqual(result.currentByExecutor, {
        [id]: { devId: 7, progress: { plan: { steps: [{ text: 'keep' }] } } },
      });
      assert.deepEqual(result.waiting, [{ devId: 8, executorId: id, eligibleExecutorIds: [id] }]);
      assert.deepEqual(result.history, [{ devId: 9, executorId: id }]);
      assert.deepEqual(result.instances, [
        { ...instance, paused: false },
        { ...instance, id: 'legacy' },
      ]);
      assert.deepEqual(result.capabilities, { executorControl: true });
      assert.deepEqual(result.unrelated, { a: { b: { c: {} } } });
      const legacy = store.put({ current, instances: [instance] }, owner);
      assert.ok(!Object.hasOwn(legacy, 'currentByExecutor'));
      assert.ok(!Object.hasOwn(legacy.instances[0], 'paused'));
      const bounded = store.put(
        { currentByExecutor: Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`id${i}`, null])) },
        owner,
      );
      assert.equal(Object.keys(bounded.currentByExecutor).length, 40);
      assert.throws(
        () =>
          store.put(
            {
              currentByExecutor: Object.fromEntries(
                Array.from({ length: 40 }, (_, i) => [`id${i}`, { text: Array(100).fill('x'.repeat(2000)) }]),
              ),
            },
            owner,
          ),
        { status: 400 },
      );
      assert.deepEqual(store.get(), bounded);
    }
  } finally {
    ocw.close();
    pack.close();
    await rm(temp, { recursive: true, force: true });
  }
});
