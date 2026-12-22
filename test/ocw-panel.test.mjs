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
  const socket = connect('token');
  t.after(() => socket.close());
  const next = async () => JSON.parse((await once(socket, 'message'))[0].data);
  assert.equal((await next()).type, 'hello');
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
