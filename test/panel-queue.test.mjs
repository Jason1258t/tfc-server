import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { openTaskStoreTfc } from '../ocw-server/lib/task-store-tfc.mjs';
import { panelQueue } from '../ocw-server/lib/panel-queue.mjs';
import { DatabaseSync } from 'node:sqlite';

const hash = (value) => createHash('sha256').update(value).digest('hex');
async function boot(t, dir, env, mock) {
  const child = spawn(
    process.execPath,
    [
      ...(mock ? ['--import', mock] : []),
      fileURLToPath(new URL(mock ? '../ocw-server/server.mjs' : '../pack-server/server.mjs', import.meta.url)),
    ],
    {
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
    },
  );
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

// Только транспорт получения публичных ключей подменён в дочернем процессе.
async function localPanel(t, pack, packToken, queueTokenFile) {
  const dir = mkdtempSync(join(tmpdir(), 'queue-api-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const mock = join(dir, 'keys.mjs');
  writeFileSync(
    mock,
    `const original=globalThis.fetch;
 globalThis.fetch=async (url,options)=>{
 if(String(url).startsWith('https://www.googleapis.com/'))return Response.json({fixture:${JSON.stringify(publicKey.export({ format: 'pem', type: 'spki' }))}});
 if(String(url).startsWith('https://firebaseappcheck.googleapis.com/'))return Response.json({keys:[${JSON.stringify({ ...publicKey.export({ format: 'jwk' }), kid: 'fixture' })}]});
 if(new URL(url).origin!==${JSON.stringify(pack)})throw Error('Только временный Pack');
 return original(url,options);
 };`,
  );
  const env = {
    OCW_PORT: '0',
    OCW_HOST: '127.0.0.1',
    WORKER_GRPC_PORT: '0',
    OCW_DATA_DIR: dir,
    OCW_TASKS_ADAPTER: 'tfc',
    OCW_PACK_BASE: pack,
    OCW_PACK_TOKEN: packToken,
    OCW_PACK_QUEUE_TOKEN_FILE: queueTokenFile,
    OCW_FIREBASE_PROJECT_ID: 'test',
    OCW_APP_CHECK_PROJECT_NUMBER: '123',
  };
  const encode = (data) => Buffer.from(JSON.stringify(data)).toString('base64url');
  function jwt(claims) {
    const payload = encode({ alg: 'RS256', kid: 'fixture' }) + '.' + encode({ exp: exp(), ...claims });
    return payload + '.' + sign('RSA-SHA256', Buffer.from(payload), privateKey).toString('base64url');
  }
  const app = jwt({ sub: 'local', iss: 'https://firebaseappcheck.googleapis.com/123', aud: ['projects/123'] });
  const call = async (server, body, sub = uid, check = app, path = '/tasks/queue/commands') =>
    fetch(server.origin + path, {
      method: path.endsWith('capabilities') ? 'GET' : 'POST',
      headers: {
        Authorization:
          'Bearer ' +
          jwt({ sub, iss: 'https://securetoken.google.com/test', aud: 'test', role: 'admin', player: true }),
        'X-Firebase-AppCheck': check,
        'Content-Type': 'application/json',
      },
      ...(path.endsWith('capabilities') ? {} : {body:JSON.stringify(body)}),
    });
  return { start: (extra) => boot(t, dir, { ...env, ...extra }, mock), call };
}
const config = { firebaseProject: 'test', appCheckProject: '123' };
const uid = 'operator1',
  project = 'example';
const exp = () => Math.floor(Date.now() / 1000) + 600;
function dispatch(store, body, claims = {}, guard = () => {}, headers = {}) {
  const h = { authorization: 'Bearer mocked.firebase.token', 'x-firebase-appcheck': 'mock', ...headers };
  const req = {
    method: 'POST',
    url: '/tasks/queue/commands',
    headers: h,
    headersDistinct: Object.fromEntries(Object.entries(h).map(([k, v]) => [k, [v]])),
  };
  return panelQueue(req, config, store, guard, () => body, {
    verifyIdTokenClaims: async () => ({ role: 'admin', player: true, sub: uid, exp: exp(), ...claims }),
    verifyAppCheck: async () => ({ exp: exp() }),
  });
}
const ref = (id) => 'tfc:pack/pack:' + id;
const entry = (t) => ({
  id: typeof t.id === 'number' ? ref(t.id) : t.id,
  expectedRev: t.rev,
  expectedGeneration: t.queueGeneration,
});
const cmd = (action, ...tasks) => ({ action, project, commandId: randomUUID(), tasks: tasks.map(entry) });
test('Панель не доверяет переданному автору, ключу OCW, игроку или просроченному входу', async () => {
  const store = {
    queueCommand() {
      assert.fail('Недопустимый вызов');
    },
  };
  const body = cmd('enqueue', { id: 1, rev: 1, queueGeneration: 0 });
  await assert.rejects(dispatch({}, body), { status: 404 });
  for (const claims of [{ player: false }, { role: 'site' }, { sub: '' }])
    await assert.rejects(dispatch(store, body, claims), { status: 403 });
  await assert.rejects(dispatch(store, body, { exp: 1 }), { status: 401 });
  await assert.rejects(dispatch(store, { ...body, actor: uid }), { status: 400 });
  await assert.rejects(
    dispatch(store, body, {}, () => {
      throw Error('Закрыто');
    }),
    /Закрыто/,
  );
  await assert.rejects(dispatch(store, body, {}, undefined, { authorization: 'Bearer ocw_machine' }), { status: 403 });
  await assert.rejects(dispatch(store, body, {}, undefined, { 'x-firebase-appcheck': '' }), { status: 401 });
});
test('Адаптер TFC и HTTP Pack — изоляция очереди, журнал и повтор после перезапуска', { timeout: 20000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-pack-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const packToken = randomUUID(),
    token = 'tfcq_' + randomBytes(32).toString('base64url'),
    queueTokenFile = join(dir, 'key');
  writeFileSync(queueTokenFile, token, { mode: 0o600 });
  writeFileSync(
    join(dir, 'keys.json'),
    JSON.stringify([{ id: 'admin', role: 'admin', name: 'admin', hash: hash(packToken) }]),
  );
  const env = {
    PACK_PANEL_QUEUE_UID: uid,
    PACK_PANEL_QUEUE_PROJECT: project,
    PACK_PANEL_QUEUE_ACTIONS: 'enqueue,withdraw,requeue,reorder',
    PACK_PANEL_QUEUE_TOKEN_SHA256: hash(token),
  };
  let server = await boot(t, dir, {});
  const adapter = () => openTaskStoreTfc({ packBase: server.origin, packToken, queueTokenFile });
  const dev = async (path, body, method = body ? 'POST' : 'GET') => {
    const r = await fetch(server.origin + '/dev/tasks' + path, {
      method,
      headers: { Authorization: 'Bearer ' + packToken, 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
    });
    assert.ok(r.ok, await r.clone().text());
    return r.json();
  };
  const create = async (changes = {}) => (await dev('', { title: randomUUID(), project, ...changes })).task;
  const a = await create(),
    b = await create(),
    c = await create({ project: 'foreign' }),
    d = await create({ workerMayTake: false });
  const command = cmd('enqueue', a);
  await assert.rejects(dispatch(adapter(), command), { status: 404 });
  await server.stop();
  server = await boot(t, dir, env);
  await assert.rejects(dispatch(adapter(), command), { status: 409 });
  await server.stop();
  env.PACK_OCW_LEGACY_MODE = 'closed';
  server = await boot(t, dir, { ...env, PACK_PANEL_QUEUE_ACTIONS: 'withdraw' });
  await assert.rejects(dispatch(adapter(), command), { status: 403 });
  await server.stop();
  server = await boot(t, dir, env);
  const send = (b, claims) => dispatch(adapter(), b, claims);
  const endpoint = server.origin + '/task-queue/v1/commands';
  for (const headers of [
    { Authorization: 'Bearer ' + packToken },
    { 'X-TFC-Panel-Queue': 'Bearer ' + token, Authorization: 'Bearer ' + packToken },
    { 'X-TFC-Panel-Queue': 'Bearer tfcq_' + 'a'.repeat(43) },
  ])
    assert.equal((await fetch(endpoint, { method: 'POST', headers })).status, 403);
  await assert.rejects(send(command, { sub: 'other' }), { status: 403 });
  await assert.rejects(send({ ...command, project: 'wrong' }), { status: 403 });
  await assert.rejects(send(cmd('enqueue', c)), { status: 403 });
  await assert.rejects(send(cmd('enqueue', d)), { status: 409 });
  await assert.rejects(send(cmd('transfer', a)), { status: 422 });
  await assert.rejects(send(cmd('enqueue', { ...a, rev: a.rev + 1 })), { status: 409 });
  await assert.rejects(send(cmd('enqueue', { ...a, queueGeneration: 99 })), { status: 409 });
  await assert.rejects(send(cmd('enqueue', { ...a, id: 'tfc:other/pack:1' })), { status: 400 });
  const panel = await localPanel(t, server.origin, packToken, queueTokenFile);
  const closed = await panel.start({ OCW_PANEL_WRITES: 'closed' });
  assert.equal((await panel.call(closed, command)).status, 409);
  await closed.stop();
  const open = await panel.start({});
  assert.equal((await panel.call(open, command, 'other')).status, 403);
  assert.equal((await panel.call(open, command, uid, 'invalid')).status, 401);
  const pair = await Promise.all(
    [1, 2].map(async () => {
      const r = await panel.call(open, command);
      assert.equal(r.status, 200);
      return r.json();
    }),
  );
  await open.stop();
  assert.deepEqual(pair.map((r) => r.replayed).sort(), [false, true]);
  const first = pair[0].tasks[0];
  assert.equal(first.queueGeneration, 1);
  assert.equal(first.status, 'queued');
  await assert.rejects(send({ ...command, action: 'withdraw' }), { status: 409 });
  const second = (await send(cmd('enqueue', b))).tasks[0];
  await assert.rejects(send(cmd('reorder', first)), { status: 409 });
  const ordered = await send(cmd('reorder', second, first));
  assert.ok(ordered.tasks[0].queuedAt < ordered.tasks[1].queuedAt);
  await assert.rejects(send(cmd('withdraw', first)), { status: 409 });
  const removed = (await send(cmd('withdraw', ordered.tasks[1]))).tasks[0];
  assert.equal(removed.workerMayTake, false);
  assert.equal(removed.status, 'todo');
  await assert.rejects(send(cmd('requeue', removed)), { status: 409 });
  const enabled = (await dev('/' + a.id, { baseRev: removed.rev, workerMayTake: true }, 'PATCH')).task;
  const again = (await send(cmd('requeue', enabled))).tasks[0];
  assert.equal(again.queueGeneration, 2);
  const log = (await dev('/' + a.id)).notes;
  assert.equal(log.filter((n) => n.text.includes(command.commandId)).length, 1);
  await server.stop();
  const fixture = new DatabaseSync(join(dir, 'dev.db'));
  fixture
    .prepare("insert into links(source,target,kind,author,created_at) values(?,?,'blocks','test',1)")
    .run('#' + b.id, '#' + a.id);
  fixture.exec(
    "create trigger fail_receipt before insert on panel_queue_receipts begin select raise(abort,'test'); end",
  );
  fixture.close();
  server = await boot(t, dir, env);
  await assert.rejects(send(cmd('withdraw', ordered.tasks[0])), { status: 409 });
  await assert.rejects(send(cmd('reorder', again, ordered.tasks[0])), { status: 409 });
  await assert.rejects(send(cmd('withdraw', again)), { status: 503 });
  assert.deepEqual((await dev('/' + a.id)).notes, log);
  assert.equal((await dev('/' + a.id)).task.rev, again.rev);
  await server.stop();
  const db = new DatabaseSync(join(dir, 'dev.db'));
  db.exec('drop trigger fail_receipt; delete from links');
  db.prepare('update tasks set claim_id=? where id=?').run('held', a.id);
  db.exec(
    'create table ordinary_launch(task_id integer,closed text);insert into ordinary_launch values(' + b.id + ',null)',
  );
  db.close();
  server = await boot(t, dir, env);
  assert.deepEqual(await send(command), { ...pair[0], replayed: true });
  await assert.rejects(send(cmd('withdraw', again)), { status: 409 });
  await assert.rejects(send(cmd('withdraw', ordered.tasks[0])), { status: 409 });
  assert.equal((await dev('/' + a.id)).task.rev, again.rev);
});

test('Глобальная очередь: отдельный допуск, смешанные проекты, атомарный пакет и повторная постановка', { timeout: 20000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-global-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const packToken = randomUUID(), token = 'tfcq_' + randomBytes(32).toString('base64url'), queueTokenFile = join(dir, 'key');
  writeFileSync(queueTokenFile, token, { mode: 0o600 });
  writeFileSync(join(dir, 'keys.json'), JSON.stringify([{ id: 'admin', role: 'admin', name: 'admin', hash: hash(packToken) }]));
  const env = {
    PACK_PANEL_QUEUE_UID: uid, PACK_PANEL_QUEUE_PROJECT: '*',
    PACK_PANEL_QUEUE_ACTIONS: 'enqueue,withdraw,requeue,reorder',
    PACK_PANEL_QUEUE_TOKEN_SHA256: hash(token), PACK_OCW_LEGACY_MODE: 'closed',
  };
  const server = await boot(t, dir, env);
  const adapter = openTaskStoreTfc({ packBase: server.origin, packToken, queueTokenFile });
  const dev = async (path, body, method = body ? 'POST' : 'GET') => {
    const r = await fetch(server.origin + '/dev/tasks' + path, { method,
      headers: { Authorization: 'Bearer ' + packToken, 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
    });
    assert.ok(r.ok, await r.clone().text());
    return r.json();
  };
  const create = async (changes = {}) => (await dev('', { title: randomUUID(), project, ...changes })).task;
  const a = await create(), b = await create({ project: 'foreign' }), c = await create({ project: null }),
    disabled = await create({ workerMayTake: false }), held = await create({ status: 'queued' });
  assert.equal((await adapter.getTask(ref(a.id)))._externalStatus, 'todo');
  const global = (action, ...tasks) => ({...cmd(action, ...tasks), project:'*'});
  const send = (body, claims) => dispatch(adapter, body, claims);
  const panel = await localPanel(t, server.origin, packToken, queueTokenFile);
  const open = await panel.start({});
  const cap = await panel.call(open, {}, uid, undefined, '/tasks/queue/capabilities');
  assert.equal(cap.status,200);
  const expected = {
    apiVersion:'task-service/v1', actions:['enqueue','withdraw','requeue','reorder'],
    projects:null, globalReorder:true, batchEnqueue:true,
  };
  assert.deepEqual(await cap.json(),expected);
  assert.deepEqual(await adapter.queueCapabilities(uid),expected);
  assert.equal((await panel.call(open,{},'not-operator',undefined,'/tasks/queue/capabilities')).status,403);
  await assert.rejects(adapter.queueCapabilities('not-operator'), {status:403});
  await assert.rejects(send(cmd('enqueue', a)), {status:403});
  await assert.rejects(send(global('enqueue', a, disabled)), {status:409});
  assert.equal((await dev('/' + a.id)).task.rev, a.rev);
  await assert.rejects(send(global('enqueue', c)), {status:409});
  const enqueue = global('enqueue', b, a);
  const inserted = await send(enqueue);
  assert.deepEqual(inserted.tasks.map(x=>x.status), ['queued','queued']);
  assert.ok(inserted.tasks[0].queuedAt < inserted.tasks[1].queuedAt);
  assert.deepEqual(await send(enqueue), {...inserted,replayed:true});
  const [qb, qa] = inserted.tasks;
  const reorder = await send(global('reorder',qa,held,qb));
  assert.equal(reorder.tasks[0].queueGeneration,qa.queueGeneration);
  assert.ok(reorder.tasks[0].queuedAt < reorder.tasks[2].queuedAt);
  await assert.rejects(send(global('withdraw',qa)), {status:409});
  const removed = (await send(global('withdraw',reorder.tasks[0]))).tasks[0];
  assert.equal(removed.workerMayTake,false);
  const requeued = (await send(global('requeue', removed))).tasks[0];
  assert.equal(requeued.workerMayTake,true);
  assert.equal(requeued.queueGeneration,removed.queueGeneration+1);
});
