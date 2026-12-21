import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { proxyDev } from '../pack-server/lib/ocw-proxy.mjs';

async function listen(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return 'http://127.0.0.1:' + server.address().port;
}
async function gateway(t, handler) {
  const base = await listen(t, handler);
  return listen(t, (req, res) => proxyDev(req, res, base));
}

test('прокси сохраняет задержку и квитанцию, не повторяет POST при разрыве', async (t) => {
  const seen = [];
  const base = await gateway(t, async (req, res) => {
    const body = (await Array.fromAsync(req)).join('');
    seen.push([req.method, req.url, body]);
    if (req.url.endsWith('partial')) {
      res.writeHead(200, { 'Content-Length': 200 });
      res.write('{"ok":true}', () => res.destroy());
    } else if (req.url.endsWith('lost')) res.destroy();
    else if (req.method === 'GET') res.end('{"receipt":1}');
    else res.writeHead(429, { 'Retry-After': '37', 'Set-Cookie': 'unrelated' }).end('{}');
  });
  const call = (path) =>
    fetch(base + '/dev/' + path, { method: 'POST', body: '{}', signal: AbortSignal.timeout(2500) });
  const limit = await call('limit');
  assert.equal(limit.status, 429);
  assert.equal(limit.headers.get('retry-after'), '37');
  assert.equal(limit.headers.get('set-cookie'), null);
  await limit.text();
  for (const path of ['partial', 'lost']) {
    const error = await call(path);
    assert.equal(error.status, 502);
    assert.deepEqual(await error.json(), { error: 'Ответ OCW не получен полностью' });
  }
  assert.deepEqual(await (await fetch(base + '/dev/receipt?id=1')).json(), { receipt: 1 });
  assert.deepEqual(seen, [
    ['POST', '/dev/limit', '{}'],
    ['POST', '/dev/partial', '{}'],
    ['POST', '/dev/lost', '{}'],
    ['GET', '/dev/receipt?id=1', ''],
  ]);
});

test('прокси передаёт событие до конца потока и закрывает источник при уходе клиента', { timeout: 5000 }, async (t) => {
  let closed, accept;
  const base = await gateway(t, (req, res) => {
    accept = req.headers.accept;
    closed = new Promise((resolve) => res.once('close', resolve));
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write('data: 1\n\n');
  });
  const response = await fetch(base + '/dev/worker/stream', {
    headers: { Accept: 'text/event-stream' },
    signal: AbortSignal.timeout(2500),
  });
  const reader = response.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: 1\n\n');
  assert.equal(accept, 'text/event-stream');
  await reader.cancel();
  await closed;
});

test(
  'обычный запрос завершается по таймауту, поток выдерживает интервал между keepalive',
  { timeout: 30000 },
  async (t) => {
    const base = await gateway(t, (req, res) => {
      if (req.url.endsWith('wait')) return;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
      const timer = setTimeout(() => res.end('data: 2\n\n'), 11000);
      res.once('close', () => clearTimeout(timer));
    });
    const opts = { signal: AbortSignal.timeout(22000) };
    const [status, data] = await Promise.all([
      fetch(base + '/dev/wait', opts).then((r) => r.status),
      fetch(base + '/dev/events', opts).then((r) => r.text()),
    ]);
    assert.equal(status, 502);
    assert.equal(data, 'data: 2\n\n');
  },
);
