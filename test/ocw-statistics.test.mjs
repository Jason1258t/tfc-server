import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createStatistics, statisticsProtocol } from '../ocw-server/lib/statistics.mjs';
import { createWsServer } from '../ocw-server/lib/ws-server.mjs';
import { createStreams } from '../ocw-server/lib/streams.mjs';
import { openStore } from '../ocw-server/lib/store.mjs';
import { materialize } from '../ocw-server/lib/panel.mjs';

test('Отдельное окно статистики, запись до ACK и независимость управления', { timeout: 10000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stats-'));
  const store = openStore(dir),
    streams = createStreams(store),
    statistics = createStatistics(dir);
  const server = createServer();
  const ws = createWsServer({
    server,
    config: { workerKey: 'test' },
    statistics,
    snapshot: () => store.snapshot.get(),
    onConnect: streams.workerStream,
    emitEvent: (e) => materialize(e, store, streams, 'main'),
  });
  const sockets = [];
  t.after(() => {
    ws.close();
    for (const s of sockets) s.close();
    server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const connect = (path = 'statistics', key = 'test') => {
    const socket = new WebSocket('ws://127.0.0.1:' + server.address().port + '/ocw/' + path, ['ocw', key]);
    sockets.push(socket);
    return socket;
  };
  const next = async (s) => JSON.parse((await once(s, 'message'))[0].data);
  const hello = async (s) => {
    assert.equal((await next(s)).payload.statisticsProtocol, statisticsProtocol);
    return s;
  };
  const env = (type, streamId, seq, payload) => ({
    type,
    workerId: 'main',
    workerEpoch: 11,
    schemaVersion: 1,
    streamId,
    seq,
    eventId: randomUUID(),
    occurredAt: Date.now(),
    payload,
  });
  const send = async (s, e) => {
    s.send(JSON.stringify(e));
    assert.deepEqual(await next(s), { type: 'ack', seq: e.seq });
  };
  const main = await hello(connect('events')),
    id = randomUUID();
  const snapshot = (seq, payload) => send(main, { ...env('snapshot', id, seq, payload), stateVersion: seq });
  await snapshot(1, { stats: [1] });
  await once(connect(), 'error');
  assert.deepEqual(store.snapshot.get().stats, [1]);
  await snapshot(2, { statisticsProtocol });
  await once(connect('statistics', 'bad'), 'error');
  const socket = await hello(connect());
  await once(connect(), 'error');
  const read = (epoch = '11') => {
    let status, body;
    statistics.respond(
      { writeHead: (n) => (status = n), end: (b) => (body = b && JSON.parse(Buffer.from(b))) },
      store.snapshot.get(),
      epoch,
    );
    return { status, body };
  };
  assert.equal(read().status, 204);
  const stream = randomUUID(),
    sample = (seq, stats = []) => env('statistics', stream, seq, { stats, qualityCases: {}, passiveStats: {} });
  await send(socket, sample(1, [1]));
  const db = new DatabaseSync(join(dir, 'statistics.db'));
  t.after(() => db.close());
  assert.equal(JSON.parse(Buffer.from(db.prepare('select body from sample').get().body)).cursor.seq, 1);
  assert.deepEqual(read().body.stats, [1]);
  assert.throws(() => read('12'), { status: 409 });
  db.exec('begin immediate');
  const ack = next(socket);
  socket.send(JSON.stringify(sample(2, ['a'.repeat(6 * 1024 * 1024)])));
  await new Promise((resolve) => setTimeout(resolve, 150));
  await snapshot(3, { statisticsProtocol, paused: true });
  assert.equal(read().body.cursor.seq, 1);
  const before = store.snapshot.get();
  assert.equal(before.paused, true);
  db.exec('commit');
  assert.equal((await ack).seq, 2);
  assert.equal(read().body.stats[0].length, 6 * 1024 * 1024);
  assert.deepEqual(store.snapshot.get(), before);
  assert.equal(store.events.cursor().seq, 3);
  const reject = async (s, e) => {
    s.send(JSON.stringify(e));
    await once(s, 'close');
  };
  await reject(socket, sample(4));
  await reject(await hello(connect()), sample(1));
  await reject(await hello(connect()), { ...sample(1), workerEpoch: 10, streamId: randomUUID() });
  const fresh = await hello(connect());
  await send(fresh, { ...sample(1, [2]), streamId: randomUUID() });
  assert.deepEqual(read().body.stats, [2]);
  const closed = once(fresh, 'close');
  main.close();
  await closed;
  await once(connect(), 'error');
});
