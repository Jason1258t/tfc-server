import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { openTaskStoreTfc } from '../ocw-server/lib/task-store-tfc.mjs';
import { openAdmissionHttp } from '../pack-server/lib/admission-http.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
async function boot(t, dir, env) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../pack-server/server.mjs', import.meta.url))], {
    env: {
      PATH: process.env.PATH,
      HOST: '127.0.0.1',
      PORT: '0',
      DATA_DIR: dir,
      REPO_DIR: dir,
      REPO_MANAGED: '0',
      AUTO_BUILD: 'off',
      TASK_ADMISSION_KEY_ID: 'admission:fixture',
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
  throw Error('Pack не запустился');
}

for (const mode of ['off', 'legacy', 'closed', 'rollback'])
  test('HTTP Pack — адресный допуск ' + mode, async (t) => {
    const enabled = mode !== 'off';
    const dir = mkdtempSync(join(tmpdir(), 'pack-http-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'service.json'),
      admissionTokenFile = join(dir, 'token');
    const token = 'tfca_' + randomBytes(32).toString('base64url');
    const config = { id: 'admission:fixture', project: 'example', role: 'worker', tokenSha256: hash(token) };
    writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
    writeFileSync(admissionTokenFile, token, { mode: 0o600 });
    assert.throws(() => openAdmissionHttp(file, 'another'));
    for (const role of ['admin', 'player']) {
      writeFileSync(file, JSON.stringify({ ...config, role }));
      assert.throws(() => openAdmissionHttp(file, config.id));
    }
    writeFileSync(file, JSON.stringify(config));
    const roles = ['admin', 'player', 'worker'];
    const keys = Object.fromEntries(roles.map((role) => [role, randomUUID()]));
    writeFileSync(
      join(dir, 'keys.json'),
      JSON.stringify(roles.map((role) => ({ id: role, name: role, role, hash: hash(keys[role]) }))),
    );
    const env = enabled
      ? { TASK_ADMISSION_HTTP_FILE: file, PACK_OCW_LEGACY_MODE: mode, PACK_OCW_ROLLBACK_KEY_ID: 'worker' }
      : {};
    const { origin, stop } = await boot(t, dir, env);
    const ordinary = (role) => ({ Authorization: 'Bearer ' + keys[role] });
    const auth = { 'X-TFC-Task-Admission': 'Bearer ' + token };
    const send = (path, headers, body, method = 'POST') =>
      fetch(origin + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        ...(method !== 'GET' && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(3000),
      });
    const { task } = await (
      await send('/dev/tasks', ordinary('admin'), { title: 'Проверка', project: 'example', status: 'queued' })
    ).json();
    const { id, project, queueGeneration: generation, rev: expectedRev } = task;
    const body = {
      queueId: randomUUID(),
      generation,
      attempt: 1,
      claimIdentity: randomUUID(),
      project,
      expectedRev,
      executorId: 'main',
      profileId: 'ordinary-free',
      expiresAt: Date.now() + 10000,
      stateVersion: 1,
    };
    const path = '/task-admission/v1/tasks/' + id + '/start-admitted';
    for (const role of roles) {
      assert.equal((await send(path, ordinary(role), body)).status, enabled ? 403 : 404);
      assert.equal((await send('/dev/tasks/' + id + '/start-admitted', ordinary(role), body)).status, 403);
    }
    if (!enabled) {
      assert.equal((await send(path, auth, body)).status, 404);
      return;
    }
    for (const p of [
      path + '/',
      path + '?x',
      path.replace('/' + id + '/', '/0' + id + '/'),
      path.replace('start-admitted', 'reconcile-launch'),
      '/dev/tasks',
    ])
      assert.equal((await send(p, auth, body)).status, 404);
    assert.equal((await send(path, auth, body, 'PUT')).status, 405);
    assert.equal((await send(path, {}, body)).status, 401);
    assert.equal((await send(path, { ...auth, ...ordinary('admin') }, body)).status, 403);
    assert.equal((await send(path, { 'X-TFC-Task-Admission': 'Bearer tfca_' + 'a'.repeat(43) }, body)).status, 403);
    assert.equal((await send(path, auth, { ...body, project: 'other' })).status, 403);
    assert.equal((await send(path, auth, { ...body, invocation: {} })).status, 400);
    const adapter = (packBase) => openTaskStoreTfc({ packBase, packToken: keys.admin, admissionTokenFile });
    const store = adapter(origin),
      ref = 'tfc:pack/pack:' + id;
    await assert.rejects(store.reconcile({ capability: true }), { status: 404 });
    assert.equal(
      (await send(path, { ...auth, 'X-TFC-Reconciliation-Authorization': 'Bearer test' }, body)).status,
      403,
    );
    if (mode === 'closed' || mode === 'rollback') {
      for (const [method, url] of [
        ['GET', 'worker'],
        ['POST', 'worker/pause'],
        ['POST', 'queue'],
        ['POST', 'worker/opencode-update'],
        ['PUT', 'worker'],
      ]) {
        const result = await send('/dev/' + url, ordinary('admin'), {}, method);
        if (mode === 'rollback' && method === 'PUT') {
          assert.equal(result.status, 403);
          continue;
        }
        assert.equal(result.status, 409, url);
        assert.equal((await result.json()).code, mode === 'closed' ? 'OCW_LEGACY_CLOSED' : 'OCW_LEGACY_NOT_READY');
      }
    }
    const first = await store.admit(ref, id, body);
    assert.equal(first.task.rev, expectedRev + 1);
    assert.ok(first.startReceipt);
    assert.deepEqual((await store.admit(ref, id, body)).startReceipt, first.startReceipt);
    await assert.rejects(store.admit(ref, id, { ...body, expectedRev: expectedRev + 1 }), { status: 409 });
    if (mode === 'rollback') {
      const snap = {
        updatedAt: Date.now(),
        paused: true,
        currentByExecutor: { main: null, freellmapi: null },
        instances: [],
        waiting: [],
        history: [],
      };
      assert.equal((await send('/dev/worker', ordinary('worker'), snap, 'PUT')).status, 200);
      assert.equal((await send('/dev/worker', ordinary('admin'), {}, 'GET')).status, 200);
      assert.deepEqual((await store.lookupAdmission(ref, body)).startReceipt, first.startReceipt);
    }
    await stop();
    const next = await boot(t, dir, env);
    assert.deepEqual((await adapter(next.origin).lookupAdmission(ref, body)).startReceipt, first.startReceipt);
  });
