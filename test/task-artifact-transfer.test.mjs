import { createServer } from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { openAuth } from '../ocw-server/lib/auth.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
async function boot(t, dir, env, component = 'pack-server') {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../' + component + '/server.mjs', import.meta.url))], {
    env: {
      PATH: process.env.PATH,
      HOST: '127.0.0.1',
      PORT: '0',
      DATA_DIR: dir,
      REPO_DIR: dir,
      REPO_MANAGED: '0',
      AUTO_BUILD: 'off',

      ...env,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  async function stop() {
    if (child.exitCode !== null || child.signalCode) return;
    const done = once(child, 'exit');
    child.kill();
    await done;
  }
  t.after(stop);
  let log = '';
  for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
    log += chunk;
    const origin = log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (!origin) continue;
    child.stdout.resume();
    return { origin, stop };
  }
  throw Error('Сервер не запустился');
}

test('TaskService передаёт вложение через HTTP Pack с закрытым каналом OCW', { timeout: 20000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'artifacts-')),
    api = mkdtempSync(join(tmpdir(), 'api-'));
  t.after(() => {
    for (const root of [dir, api]) rmSync(root, { recursive: true, force: true });
  });
  const keys = ['admin', 'worker'].map((role) => ({ id: role, name: role, role, token: randomUUID() }));
  writeFileSync(join(dir, 'keys.json'), JSON.stringify(keys.map(({ token, ...k }) => ({ ...k, hash: hash(token) }))));
  const { origin: pack } = await boot(t, dir, { PACK_OCW_LEGACY_MODE: 'closed' });
  async function create() {
    const r = await fetch(pack + '/dev/tasks', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + keys[0].token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: randomUUID(), project: 'example' }),
    });
    assert.equal(r.status, 201);
    return (await r.json()).task.id;
  }
  const id = await create(),
    other = await create();
  const db = new DatabaseSync(join(dir, 'dev.db'), { readOnly: true });
  t.after(() => db.close());
  const count = () => db.prepare('select count(*) n from files').get().n;
  const auth = openAuth(api);
  const sender = { key: 'ocwa_' + randomBytes(32).toString('base64url') },
    another = await auth.add('another', 'admin', 'test'),
    worker = await auth.add('worker', 'worker', 'test');
  const env = {
    OCW_PORT: '0',
    OCW_HOST: '127.0.0.1',
    OCW_DATA_DIR: api,
    WORKER_GRPC_PORT: '0',
    OCW_PANEL_WRITES: 'closed',
    OCW_TASKS_ADAPTER: 'tfc',
    OCW_PACK_BASE: pack,
    OCW_PACK_TOKEN: keys[0].token,
    OCW_MAX_BLOB_SIZE: '512',
  };
  let server = await boot(t, api, env, 'ocw-server');
  const path = (n) => '/tasks/' + encodeURIComponent('tfc:pack/pack:' + n) + '/artifacts';
  const data = Buffer.from([0, 255, 1, 2]),
    name = 'Проверка.log',
    sha = hash(data);
  const upload = (headers = {}, key = sender.key, route = path(id) + '/content', body = data) =>
    fetch(server.origin + route, {
      method: 'POST',
      headers: {
        'X-OCW-Artifact': 'Bearer ' + key,
        'X-File-Name': encodeURIComponent(name),
        'X-File-Sha256': sha,
        ...headers,
      },
      body,
    });
  assert.equal((await upload()).status, 404);
  await checkMetadata(server.origin, another.key, 'tfc:pack/pack:' + other, true);
  await server.stop();
  env.OCW_ARTIFACT_TOKEN_SHA256 = hash(sender.key);
  server = await boot(t, api, { ...env, OCW_PACK_TOKEN: keys[1].token }, 'ocw-server');
  assert.equal((await upload()).status, 403);
  await server.stop();
  server = await boot(t, api, env, 'ocw-server');
  const special = { 'X-OCW-Artifact': 'Bearer ' + sender.key };
  const normal = { Authorization: 'Bearer ' + another.key };
  const firebase = { Authorization: 'Bearer mock.firebase.token', 'X-Firebase-AppCheck': 'mock' };
  const taskUrl = path(id).split('/artifacts')[0];
  const before = db.prepare('select rev,title from tasks where id=?').get(id);
  for (const headers of [
    special,
    { Authorization: 'Bearer ' + sender.key },
    { ...normal, ...special },
    { ...firebase, ...special },
  ]) {
    for (const [method, url] of [
      ['GET', '/admin/keys'],
      ['POST', '/admin/keys'],
      ['POST', '/dev/worker/pause'],
      ['PATCH', taskUrl],
      ['POST', path(id)],
      ['GET', path(id)],
    ]) {
      const res = await fetch(server.origin + url, {
        method,
        headers,
        ...(method !== 'GET' && {
          body: JSON.stringify({ name: 'invalid', role: 'admin', title: 'invalid', baseRev: before.rev }),
        }),
      });
      assert.equal(res.status, 403, method + ' ' + url);
    }
  }
  assert.deepEqual(db.prepare('select rev,title from tasks where id=?').get(id), before);
  for (const headers of [normal, firebase]) {
    assert.equal((await upload(headers)).status, 403);
    assert.equal(
      (await fetch(server.origin + path(id) + '/content', { method: 'POST', headers, body: data })).status,
      403,
    );
  }
  for (const key of [another.key, worker.key]) assert.equal((await upload({}, key)).status, 403);
  assert.equal((await upload({ 'X-File-Name': '..%2Fname.log' })).status, 400);
  assert.equal((await upload({}, sender.key, path(id) + '/content?redirect=1')).status, 404);
  assert.equal((await upload({}, sender.key, path(id) + '/content/')).status, 404);
  assert.equal((await upload({}, sender.key, path(id) + '/content', Buffer.alloc(0))).status, 400);
  assert.equal(
    (
      await fetch(server.origin + path(id) + '/content', {
        method: 'DELETE',
        headers: { 'X-OCW-Artifact': 'Bearer ' + sender.key },
      })
    ).status,
    405,
  );
  assert.equal((await upload({}, sender.key, path(id).replace('pack', 'other') + '/content')).status, 400);
  assert.equal((await upload({ 'X-File-Sha256': hash('bad') })).status, 409);
  assert.equal((await upload({}, sender.key, undefined, Buffer.alloc(513))).status, 413);
  assert.equal((await upload({ 'X-File-Name': 'test.exe' })).status, 415);
  assert.equal(count(), 0);
  const both = await Promise.all([upload(), upload()]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 201]);
  const results = await Promise.all(both.map((r) => r.json()));
  const { artifact } = results[0];
  assert.deepEqual(results[1].artifact, artifact);
  assert.equal(artifact.name, name);
  assert.equal(artifact.sha256, sha);
  assert.equal(artifact.size, data.length);
  assert.equal(count(), 1);
  const read = (url, key = sender.key) =>
    fetch(server.origin + url, { headers: { 'X-OCW-Artifact': 'Bearer ' + key } });
  const content = '/' + artifact.file_id + '/content';
  assert.equal((await read(path(id) + content, worker.key)).status, 403);
  assert.equal((await read(path(other) + content)).status, 404);
  const result = await read(path(id) + content);
  assert.equal(result.status, 200);
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), data);
  assert.deepEqual(
    (await (await fetch(server.origin + path(id), { headers: { Authorization: 'Bearer ' + another.key } })).json())
      .artifacts,
    [artifact],
  );
  await server.stop();
  server = await boot(t, api, env, 'ocw-server');
  assert.equal((await upload()).status, 200);
  assert.equal(count(), 1);
  writeFileSync(join(dir, 'dev-files', sha), Buffer.alloc(data.length));
  assert.equal((await read(path(id) + content)).status, 502);
  assert.equal((await upload()).status, 502);
  assert.equal(count(), 1);
});

async function checkMetadata(origin, key, ref, tfc = false) {
  const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
  const route = origin + '/tasks/' + encodeURIComponent(ref) + '/artifacts';
  const list = async () => {
    const r = await fetch(route, { headers });
    assert.equal(r.status, 200);
    return (await r.json()).artifacts;
  };
  assert.deepEqual(await list(), []);
  const r = await fetch(route, {
    method: 'POST',
    headers,
    body: JSON.stringify({ file_id: 'meta', name: 'meta.log' }),
  });
  const result = await r.json();
  assert.equal(r.status, 201, JSON.stringify(result));
  const after = await list();
  assert.deepEqual(after, result.artifacts);
  if (tfc) assert.deepEqual(after, []);
  else assert.equal(after[0].file_id, 'meta');
  assert.equal((await fetch(route + '/content', { method: 'POST', headers, body: 'bytes' })).status, 404);
}

for (const mode of ['builtin', 'compatible', 'supabase'])
  test('Без передачи байтов — JSON артефактов ' + mode, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'api-meta-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { key } = await openAuth(dir).add('admin', 'admin', 'test');
    const env = {
      OCW_PORT: '0',
      OCW_HOST: '127.0.0.1',
      OCW_DATA_DIR: dir,
      WORKER_GRPC_PORT: '0',
      OCW_TASKS_ADAPTER: mode === 'compatible' ? mode : 'builtin',
    };
    let ref;
    if (mode === 'supabase') {
      // Только локальное моделирование REST, без подключения к проекту.
      const row = { id: randomUUID(), title: 'metadata', rev: 1, artifacts: '[]' };
      ref = row.id;
      const stub = createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        const path = req.url.split('?')[0];
        let result;
        switch (path) {
          case '/rest/v1/rpc/ts_reset_claims_on_start':
            result = 0;
            break;
          case '/rest/v1/ts_tasks':
            result = [row];
            break;
          case '/rest/v1/rpc/ts_update_task':
            Object.assign(row, JSON.parse(body).p_changes);
            row.rev++;
            result = [row];
            break;
          case '/rest/v1/rpc/ts_insert_note':
            result = 1;
            break;
          case '/rest/v1/ts_notes':
            result = [];
            break;
          default:
            res.statusCode = 404;
            result = {};
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(result));
      }).listen(0, '127.0.0.1');
      await once(stub, 'listening');
      t.after(() => {
        stub.close();
        stub.closeAllConnections();
      });
      Object.assign(env, {
        OCW_TASKS_STORAGE: 'supabase',
        OCW_TASKS_SUPABASE_URL: 'http://127.0.0.1:' + stub.address().port,
        OCW_TASKS_SUPABASE_SERVICE_ROLE_KEY: randomUUID(),
      });
    }
    const { origin } = await boot(t, dir, env, 'ocw-server');
    if (!ref) {
      const r = await fetch(origin + '/tasks', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'metadata' }),
      });
      const task = await r.json();
      assert.equal(r.status, 201, JSON.stringify(task));
      ref = task.id;
    }
    await checkMetadata(origin, key, ref);
  });
