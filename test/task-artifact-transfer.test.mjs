import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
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
  const sender = await auth.add('sender', 'admin', 'test'),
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
        Authorization: 'Bearer ' + key,
        'X-File-Name': encodeURIComponent(name),
        'X-File-Sha256': sha,
        ...headers,
      },
      body,
    });
  assert.equal((await upload()).status, 404);
  await server.stop();
  env.OCW_ARTIFACT_KEY_ID = sender.id;
  server = await boot(t, api, { ...env, OCW_PACK_TOKEN: keys[1].token }, 'ocw-server');
  assert.equal((await upload()).status, 403);
  await server.stop();
  server = await boot(t, api, env, 'ocw-server');
  for (const key of [another.key, worker.key]) assert.equal((await upload({}, key)).status, 403);
  assert.equal((await upload({ 'X-File-Name': '..%2Fname.log' })).status, 400);
  assert.equal((await upload({}, sender.key, path(id) + '/content?redirect=1')).status, 404);
  assert.equal((await upload({}, sender.key, path(id) + '/content/')).status, 404);
  assert.equal((await upload({}, sender.key, path(id) + '/content', Buffer.alloc(0))).status, 400);
  assert.equal(
    (
      await fetch(server.origin + path(id) + '/content', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + sender.key },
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
  const read = (url, key = sender.key) => fetch(server.origin + url, { headers: { Authorization: 'Bearer ' + key } });
  const content = '/' + artifact.file_id + '/content';
  assert.equal((await read(path(id) + content, worker.key)).status, 403);
  assert.equal((await read(path(other) + content)).status, 404);
  const result = await read(path(id) + content);
  assert.equal(result.status, 200);
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), data);
  assert.deepEqual((await (await read(path(id))).json()).artifacts, [artifact]);
  await server.stop();
  server = await boot(t, api, env, 'ocw-server');
  assert.equal((await upload()).status, 200);
  assert.equal(count(), 1);
  writeFileSync(join(dir, 'dev-files', sha), Buffer.alloc(data.length));
  assert.equal((await read(path(id) + content)).status, 502);
  assert.equal((await upload()).status, 502);
  assert.equal(count(), 1);
});
