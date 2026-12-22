import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createIntegration } from '../ocw-server/lib/integration.mjs';
import { createWsServer } from '../ocw-server/lib/ws-server.mjs';
import { createStreams } from '../ocw-server/lib/streams.mjs';
import { openStore } from '../ocw-server/lib/store.mjs';
import { decodeVarint, encodeVarint } from '../ocw-server/lib/protobuf.mjs';
import { commandView, materialize, panelCommand, panelIdentity } from '../ocw-server/lib/panel.mjs';
import { openTaskStoreTfc } from '../ocw-server/lib/task-store-tfc.mjs';

function dir(t) {
  const path = mkdtempSync(join(tmpdir(), 'panel-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
test('Панель требует App Check и игрока, только администратор управляет', async () => {
  const req = { headers: { authorization: 'Bearer x.y.z' } },
    config = { firebaseProject: 'p', appCheckProject: '1' };
  let claims = { sub: 'u', role: 'admin' };
  const verify = {
    verifyIdTokenClaims: () => claims,
    verifyAppCheck: (token, id) => {
      assert.equal(id, '1');
      assert.equal(token, 'app');
    },
  };
  const check = () => panelIdentity(req, config, null, verify);
  await assert.rejects(check(), { status: 401 });
  req.headers['x-firebase-appcheck'] = 'app';
  await assert.rejects(check(), { status: 403 });
  claims = { ...claims, player: true };
  assert.equal((await check()).role, 'admin');
  claims.role = 'worker';
  assert.equal((await check()).role, 'site');
});

test('Команда с квитанцией, повтором, конфликтом и потерей ответа', async (t) => {
  const n = Date.now();
  assert.equal(decodeVarint(encodeVarint(n), 0).value, n);
  const integration = createIntegration({ config: { dataDir: dir(t), workerGrpc: {} } });
  t.after(() => integration.close());
  let calls = 0;
  const receipt = { state: 'APPLIED', result: Buffer.from('{"paused":true}'), stateVersion: 2 };
  integration.channels.grpc.pauseExecutor = async (f) => {
    calls++;
    assert.equal(f.executorId, 'main');
    assert.equal(f.expectedStateVersion, 1);
    return { ...receipt, commandId: f.commandId };
  };
  const command = (action) =>
    panelCommand(integration, 'main', { commandId: 'one', expectedStateVersion: 1 }, 'u', 'main', action);
  for (let i = 0; i < 2; i++) {
    const row = commandView(await command('pause'));
    assert.equal(row.state, 'applied');
    assert.deepEqual(row.result, { paused: true, executorId: 'main' });
  }
  assert.equal(calls, 1);
  await assert.rejects(command('resume'), { status: 409 });
  integration.channels.grpc.resumeExecutor = () => {
    throw Error('timeout');
  };
  const lost = await panelCommand(
    integration,
    'main',
    { commandId: 'two', expectedStateVersion: 2 },
    'u',
    '',
    'resume',
  );
  assert.equal(lost.state, 'reconciling');
  integration.channels.grpc.getCommandResult = async () => ({ ...receipt, found: true });
  assert.equal((await integration.reconcileCommand('main', 'two')).state, 'applied');
});

test('WS проверяет ключ до hello, подтверждает запись и отдаёт SSE и историю', { timeout: 5000 }, async (t) => {
  const store = openStore(dir(t)),
    streams = createStreams(store);
  const server = createServer((req, res) => streams.panelStream(res));
  const ws = createWsServer({
    server,
    config: { workerKey: 'token' },
    onConnect: streams.workerStream,
    emitEvent: (e) => materialize(e, store, streams, 'main'),
  });
  t.after(() => {
    ws.close();
    server.closeAllConnections();
    server.close();
    store.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = '127.0.0.1:' + server.address().port;
  const stream = await fetch('http://' + addr);
  const reader = stream.body.getReader();
  const read = async () => new TextDecoder().decode((await reader.read()).value);
  assert.match(await read(), /"worker":null/);
  const connect = (key) => new WebSocket('ws://' + addr + '/ocw/events', ['ocw', key]);
  await once(connect('wrong'), 'error');
  let socket = connect('token');
  t.after(() => socket.close());
  const next = async () => JSON.parse((await once(socket, 'message'))[0].data);
  assert.equal((await next()).payload.cursor, null);
  await once(connect('token'), 'error');
  const send = async (seq, type, payload) => {
    socket.send(
      JSON.stringify({
        seq,
        type,
        payload,
        schemaVersion: 1,
        workerId: 'main',
        workerEpoch: 10,
        streamId: 's',
        occurredAt: Date.now(),
        eventId: 'e' + seq,
        stateVersion: seq === 2 ? 1 : 2,
      }),
    );
    assert.equal((await next()).seq, seq);
  };
  await send(1, 'snapshot', { paused: true });
  assert.match(await read(), /"paused":true/);
  await send(2, 'snapshot', { paused: false });
  assert.equal(store.snapshot.get().paused, true);
  await send(3, 'event', {
    devId: 1,
    number: 1,
    queueId: 'q',
    outcome: 'completed',
    final: true,
    events: [{ k: 'text', text: 'ok' }],
  });
  assert.equal(store.sessions.get(1, 'q#1').eventsRaw[0].text, 'ok');
  socket.close();
  await once(socket, 'close');
  socket = connect('token');
  assert.equal((await next()).payload.cursor.seq, 3);
  await send(4, 'event', { devId: 1, attempt: 2, events: [{ k: 'text', text: 'after reconnect' }] });
  assert.equal(store.events.loadTail(1).events[0].text, 'after reconnect');
  await reader.cancel();
});

test('Адаптер передаёт порядок очереди и читает журнал из ответа трекера', async (t) => {
  const tasks = [
    { id: 2, queuedAt: 7 },
    { id: 1, queuedAt: 7 },
    { id: 3, queuedAt: null },
  ].map((x) => ({ ...x, workerMayTake: false, queueGeneration: 5, status: 'queued' }));
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.endsWith('/dev/tasks/1')) return Response.json({ notes: [{ id: 2, text: 'x', createdAt: 9 }] });
    assert.match(url, /status=queued&order=queue/);
    return Response.json({ tasks });
  });
  const store = openTaskStoreTfc({ packBase: 'http://localhost', packToken: 'test' });
  const rows = await store.listTasks({ state: 'queued', sort: 'queued_at', limit: 2 });
  assert.deepEqual(
    rows.map((x) => x._externalDevId),
    [1, 2],
  );
  assert.equal(rows[0].workerMayTake, false);
  assert.equal(rows[0].queueGeneration, 5);
  assert.equal((await store.listNotes(rows[0].id))[0].createdAt, 9);
});

test('Курсор и хвост переживают перезапуск, повтор безопасен, разрыв и ошибка записи не получают ack', (t) => {
  const path = dir(t);
  let store = openStore(path),
    streams = createStreams(store);
  const event = (seq, payload) => ({
    workerId: 'main',
    workerEpoch: 42,
    streamId: 's',
    occurredAt: 100 + seq,
    seq,
    eventId: 'e' + seq,
    stateVersion: 1,
    type: seq === 1 ? 'snapshot' : 'event',
    payload,
  });
  const send = (e) => materialize(e, store, streams, 'main');
  const first = event(1, { paused: false });
  const second = event(2, { devId: 7, attempt: 1, events: [{ k: 'text', text: 'первая' }] });
  assert.equal(send(first), 1);
  assert.equal(send(second), 2);
  store.close();
  store = openStore(path);
  streams = createStreams(store);
  t.after(() => store.close());
  assert.equal(store.events.cursor().seq, 2);
  assert.equal(send(second), 2);
  assert.throws(() => send({ ...second, payload: {} }), /Конфликт/);
  assert.throws(() => send(event(4, {})), /последовательность/);
  assert.throws(() => send(event(3, {})), /Нужны/);
  assert.throws(() => send({ ...first, workerEpoch: 1 }), /устарел/);
  assert.equal(store.events.cursor().seq, 2);
  const third = event(3, { ...second.payload, events: [{ k: 'text', text: 'вторая' }] });
  assert.equal(send(third), 3);
  assert.deepEqual(
    store.events.loadTail(7).events.map((e) => e.text),
    ['первая', 'вторая'],
  );
  assert.equal(send(second), 3);
  assert.equal(send({ ...first, streamId: 'rotated', eventId: 'rotated', occurredAt: 104 }), 1);
  assert.throws(() => send(first), /закрыт/);
  assert.equal(send({ ...first, workerEpoch: 43, streamId: 'new' }), 1);
  assert.throws(() => send(third), /устарел/);
});

test('Firebase ID и App Check проверяются по разным ключам и аудиториям', async (t) => {
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const keys = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
  const id = keys(),
    app = keys();
  t.mock.method(globalThis, 'fetch', async (url) =>
    Response.json(
      url.includes('appcheck')
        ? { keys: [{ ...app.publicKey.export({ format: 'jwk' }), kid: 'k' }] }
        : { k: id.publicKey.export({ type: 'spki', format: 'pem' }) },
    ),
  );
  const b = (x) => Buffer.from(JSON.stringify(x)).toString('base64url');
  const token = (key, claims) => {
    const data = b({ alg: 'RS256', kid: 'k' }) + '.' + b(claims);
    return data + '.' + sign('RSA-SHA256', Buffer.from(data), key.privateKey).toString('base64url');
  };
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const user = { sub: 'u', exp, iss: 'https://securetoken.google.com/site', aud: 'site', player: true, role: 'admin' };
  const proof = { sub: 'app', exp: exp - 30, iss: 'https://firebaseappcheck.googleapis.com/1', aud: ['projects/1'] };
  const identity = (a, p) =>
    panelIdentity(
      { headers: { authorization: 'Bearer ' + a, 'x-firebase-appcheck': p } },
      { firebaseProject: 'site', appCheckProject: '1' },
    );
  const bearer = token(id, user),
    check = token(app, proof);
  assert.equal((await identity(bearer, check)).exp, exp - 30);
  await assert.rejects(identity(bearer, token(id, proof)), { status: 401 });
  await assert.rejects(identity(token(id, { ...user, aud: 'wrong' }), check), { status: 401 });
  await assert.rejects(identity(bearer, token(app, { ...proof, aud: ['projects/2'] })), { status: 401 });
  await assert.rejects(identity(token(id, { ...user, player: false }), check), { status: 403 });
});

test('HTTP — оба старых пути управления требуют admin и используют журнал панели', { timeout: 10000 }, async (t) => {
  const { spawn } = await import('node:child_process');
  const { openAuth } = await import('../ocw-server/lib/auth.mjs');
  const path = dir(t),
    auth = openAuth(path);
  const worker = await auth.add('writer', 'worker', 'test'),
    admin = await auth.add('owner', 'admin', 'test');
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('../ocw-server/', import.meta.url),
    env: { OCW_PORT: '0', OCW_DATA_DIR: path, WORKER_GRPC_PORT: '0' },
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await once(child, 'exit');
    }
  });
  const [line] = await once(child.stdout, 'data');
  const host = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const post = (path, who, body) =>
    fetch(host + path, { method: 'POST', headers: { authorization: 'Bearer ' + who.key }, body: JSON.stringify(body) });
  const command = { workerId: 'main', commandId: 'once', method: 'PauseExecutor', expectedStateVersion: 1 };
  for (const path of ['/dev/worker/pause', '/dev/command', '/dev/sse/command']) {
    assert.equal((await post(path, worker, command)).status, 403);
    assert.equal((await post(path, admin, command)).status, 200);
  }
  assert.equal((await post('/dev/command', admin, { ...command, method: 'ResumeExecutor' })).status, 409);
  assert.equal((await post('/dev/sse/command', admin, { ...command, workerId: 'foreign' })).status, 403);
});
