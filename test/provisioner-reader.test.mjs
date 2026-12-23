import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { openAuth } from '../ocw-server/lib/auth.mjs';
import { openKeys } from '../pack-server/lib/keys.mjs';
import { openDev } from '../pack-server/lib/dev.mjs';
import { bootAuthorityFixture } from './authority-http-fixture.mjs';
test('dedicated root provisioner reader: actual canonical open/queue/task GET only, legacy site unaffected', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'provisioner-reader-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, 'ocw'),
    pack = join(root, 'pack');
  const auth = openAuth(data),
    reader = await auth.add('Provisioning reader', 'site', 'fixture'),
    ordinary = await auth.add('Ordinary site', 'site', 'fixture');
  const packAuth = await openKeys(pack).add('fixture worker', 'worker', 'fixture');
  const seed = openDev(pack);
  const admin = { via: 'key', role: 'admin', id: 'fixture', name: 'fixture' };
  const [, q] = await seed.route(
    'POST',
    ['tasks'],
    new URLSearchParams(),
    { title: 'fixture queued', project: 'tfc-server', status: 'queued' },
    admin,
  );
  await seed.route(
    'POST',
    ['tasks'],
    new URLSearchParams(),
    { title: 'fixture open', project: 'tfc-server', status: 'todo' },
    admin,
  );
  seed.close();
  const p = await bootAuthorityFixture(pack);
  t.after(p.stop);
  const child = spawn(process.execPath, [new URL('../ocw-server/server.mjs', import.meta.url).pathname], {
    env: {
      PATH: process.env.PATH,
      OCW_PORT: '0',
      OCW_HOST: '127.0.0.1',
      OCW_DATA_DIR: data,
      OCW_TASKS_ADAPTER: 'tfc',
      OCW_PACK_BASE: p.origin,
      OCW_PACK_TOKEN: packAuth.key,
      OCW_PROVISIONER_READER_ID: reader.id,
      WORKER_GRPC_PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const p = once(child, 'exit');
      child.kill();
      await p;
    }
  });
  child.stderr.resume();
  const [line] = await once(child.stdout, 'data');
  child.stdout.resume();
  const origin = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(origin, String(line));
  const call = (path, key = reader.key, method = 'GET', headers = {}) =>
    fetch(origin + path, {
      method,
      headers: { authorization: 'Bearer ' + key, ...headers },
      ...(method === 'GET' ? {} : { body: '{}' }),
    });
  const list = await call('/tasks?state=queued&sort=queued_at&limit=1000&offset=0');
  assert.equal(list.status, 200);
  assert.equal((await list.json()).tasks[0]._externalDevId, q.task.id);
  const open = await call('/tasks?state=open&sort=created_at&limit=200&offset=0');
  assert.equal(open.status, 200);
  assert.equal((await open.json()).count, 1);
  const task = await call('/tasks/' + encodeURIComponent('tfc:pack/pack:' + q.task.id));
  assert.equal(task.status, 200);
  assert.equal((await task.json()).project, 'tfc-server');
  for (const [path, method, headers] of [
    ['/dev/session/log', 'POST', {}],
    ['/dev/worker', 'GET', {}],
    ['/auth/me', 'GET', {}],
    ['/tasks', 'GET', {}],
    ['/tasks?state=queued&sort=queued_at&limit=1000&offset=0&project=tfc-server', 'GET', {}],
    ['/tasks/tfc%3Apack%2Fpack%3A1/start', 'POST', {}],
    ['/tasks/tfc%3Apack%2Fpack%3A1', 'PATCH', {}],
    ['/tasks?state=queued&sort=queued_at&limit=1000&offset=0', 'GET', { 'x-firebase-appcheck': 'other' }],
  ])
    assert.equal((await call(path, reader.key, method, headers)).status, 403, path);
  assert.equal((await call('/auth/me', ordinary.key)).status, 200);
  assert.equal((await call('/dev/worker', ordinary.key)).status, 200);
});
