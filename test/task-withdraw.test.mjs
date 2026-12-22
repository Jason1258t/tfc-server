import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { openAuth } from '../ocw-server/lib/auth.mjs';
import { openTaskStore } from '../ocw-server/lib/task-store.mjs';
import { createTaskApi } from '../ocw-server/lib/task-api.mjs';

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'queue-withdraw-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function boot(t, dir, env) {
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('../ocw-server/', import.meta.url),
    env: {
      PATH: process.env.PATH,
      OCW_DATA_DIR: dir,
      OCW_PORT: '0',
      OCW_HOST: '127.0.0.1',
      WORKER_GRPC_PORT: '0',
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
  throw Error('Нет готовности API');
}
test('Снятие через HTTP только назначенным администратором и с актуальной ревизией', { timeout: 20000 }, async (t) => {
  const dir = temporary(t),
    auth = openAuth(dir);
  const admin = await auth.add('owner', 'admin', 'test'),
    another = await auth.add('other', 'admin', 'test'),
    worker = await auth.add('worker', 'worker', 'test'),
    site = await auth.add('site', 'site', 'test');
  const enabled = { OCW_QUEUE_WITHDRAW_ADMIN_ID: admin.id };
  let server = await boot(t, dir, {});
  async function send(path, body, key = admin.key, headers = {}, method = body ? 'POST' : 'GET') {
    const r = await fetch(server.origin + '/tasks' + path, {
      method,
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', ...headers },
      ...(method !== 'GET' && { body: JSON.stringify(body) }),
    });
    return { status: r.status, data: await r.json() };
  }
  const create = async () => {
    const { status, data } = await send('', { title: 'Проверка', state: 'queued', executor: 'main' });
    assert.equal(status, 201);
    return data;
  };
  const task = await create(),
    root = '/' + task.id,
    path = root + '/withdraw',
    body = { expectedRev: task.rev, expectedQueuedAt: task.queuedAt };
  assert.equal((await send(path, body)).status, 404);
  await server.stop();
  server = await boot(t, dir, { ...enabled, OCW_PANEL_WRITES: 'closed' });
  const closed = await send(path, body);
  assert.equal(closed.status, 409);
  assert.equal(closed.data.code, 'OCW_DIRECT_CLOSED');
  await server.stop();
  server = await boot(t, dir, enabled);
  const before = await send(root);
  for (const key of [site.key, worker.key, another.key, 'mock.firebase.token'])
    assert.equal((await send(path, body, key)).status, 403);
  assert.equal((await send(path, body, admin.key, { 'X-Firebase-AppCheck': 'test' })).status, 403);
  assert.equal((await send(path, body, 'mock.firebase.token', { 'X-Firebase-AppCheck': 'test' })).status, 403);
  assert.equal((await send(path, undefined)).status, 405);
  assert.equal((await send(path + '?x', body)).status, 404);
  for (const changes of [{ actor: 'owner' }, { expectedRev: '1' }, { state: 'done' }, { expectedQueuedAt: null }])
    assert.equal((await send(path, { ...body, ...changes })).status, 400);
  for (const changes of [{ expectedRev: task.rev + 1 }, { expectedQueuedAt: task.queuedAt + 1 }])
    assert.equal((await send(path, { ...body, ...changes })).status, 409);
  assert.deepEqual(await send(root), before);
  const results = await Promise.all([send(path, body), send(path, body)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const after = (await send(root)).data;
  assert.equal(after.rev, task.rev + 1);
  assert.equal(after.state, 'open');
  assert.equal(after.queuedAt, null);
  assert.equal(after.workerMayTake, false);
  assert.equal(after.executor, 'main');
  assert.equal(after.notesCount, before.data.notesCount + 1);
  assert.equal(after.notes.at(-1).author, admin.name);
  assert.ok(after.notes.at(-1).text.includes(admin.id));
  const claim = { instanceId: 'main', claimTtl: 60000 };
  assert.equal((await send(root + '/claim', claim, worker.key)).status, 409);
  const next = await create();
  assert.equal((await send('/' + next.id + '/claim', claim, worker.key)).status, 201);
  const held = (await send('/' + next.id)).data;
  assert.equal(
    (await send('/' + next.id + '/withdraw', { expectedRev: held.rev, expectedQueuedAt: next.queuedAt })).status,
    409,
  );
  assert.deepEqual((await send('/' + next.id)).data, held);
  await server.stop();
  server = await boot(t, dir, { ...enabled, OCW_TASKS_ADAPTER: 'compatible' });
  assert.equal((await send(path, body)).status, 422);
});
test('CAS захвата после снятия, следы аренды и откат при отказе журнала', async (t) => {
  const store = openTaskStore(temporary(t));
  t.after(() => store.close());
  const actor = { role: 'admin', id: 'owner', name: 'admin' },
    id = 'a'.repeat(32);
  const task = store.insertTask({ id, title: 'Проверка', state: 'queued', queuedAt: 123, author: 'test' });
  const cas = { expectedRev: task.rev, expectedQueuedAt: task.queuedAt };
  store.db.exec("update ts_tasks set claim_id='old'");
  await assert.rejects(store.withdraw(id, cas, actor), { status: 409 });
  store.db.exec(
    "update ts_tasks set claim_id=null; create trigger fail before insert on ts_notes begin select raise(abort,'test'); end",
  );
  await assert.rejects(store.withdraw(id, cas, actor), /test/);
  assert.deepEqual(store.getTask(id), task);
  store.db.exec('drop trigger fail');
  const tx = store.tx;
  // Снятие попадает перед началом транзакции уже проверенного захвата.
  store.tx = async (fn) => {
    await store.withdraw(id, cas, actor);
    return tx(fn);
  };
  const api = createTaskApi({ taskStore: store });
  await assert.rejects(api.handle('POST', ['tasks', id, 'claim'], {}, {}, actor), { status: 409 });
  assert.equal(store.getTask(id).workerMayTake, false);
  assert.equal(store.getTask(id).claimId, null);
  assert.equal(store.listNotes(id).length, 1);
});
