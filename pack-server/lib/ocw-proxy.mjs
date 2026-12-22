/**
 * Временный compatibility proxy: pack server → OCW server для маршрутов /dev/*.
 * pack server больше не владеет worker_snapshot / worker_sessions — они живут в OCW сервере.
 * Все запросы /dev/* перенаправляются туда, пока прокси включён (OCW_PROXY_BASE).
 *
 * Срок удаления: после того как клиент/воркер переключатся на конфигурацию OCW сервера
 * и compatibility больше не нужен — удалить этот файл и OCW_PROXY_BASE из pack server
 * (см. задачу #821, чек-лист п.4; ориентировочно не позднее следующего релиза pack server).
 */
import http from 'node:http';

/** Перенаправить запрос на OCW сервер, вернуть true если ответ отправлен. */
export async function proxyDev(req, res, ocwBase) {
  const url = new URL(req.url ?? '/', 'http://x');
  const target = ocwBase.replace(/\/$/, '') + url.pathname + url.search;
  const body = await readRawBody(req);
  const headers = {};
  if (req.headers.authorization) headers['Authorization'] = req.headers.authorization;
  if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
  if (body.length) headers['Content-Length'] = String(body.length);

  if (req.headers.accept) headers.Accept = req.headers.accept;
  if (res.destroyed) return true;
  return new Promise((resolve) => {
    let settled = false;
    const r = http.request(target, { method: req.method, headers, timeout: 10_000 });
    function finish() {
      if (settled) return false;
      settled = true;
      res.off('close', disconnect);
      resolve(true);
      return true;
    }
    function disconnect() {
      if (finish()) r.destroy();
    }
    function fail() {
      if (!finish()) return;
      r.destroy();
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      res.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'Ответ OCW не получен полностью' }));
    }
    res.once('close', disconnect);
    r.once('error', fail);
    r.once('timeout', fail);
    r.once('response', (up) => {
      up.on('error', fail);
      if (settled) return up.destroy();
      up.once('aborted', fail);
      const responseHeaders = {
        'Content-Type': up.headers['content-type'] ?? 'application/json',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': req.headers.origin ?? '*',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        ...(up.headers['retry-after'] ? { 'Retry-After': up.headers['retry-after'] } : {}),
        ...(up.headers['access-control-expose-headers']
          ? { 'Access-Control-Expose-Headers': up.headers['access-control-expose-headers'] }
          : {}),
      };
      // Поток не заканчивается между событиями. Штатный keepalive приходит раз в 20 секунд.
      if (
        req.method === 'GET' &&
        up.statusCode === 200 &&
        /^text\/event-stream(?:\s*;|$)/i.test(up.headers['content-type'] ?? '')
      ) {
        up.setTimeout(90_000, fail);
        res.writeHead(up.statusCode, responseHeaders);
        res.flushHeaders();
        up.once('end', finish);
        up.pipe(res);
        return;
      }
      // Обычный ответ отдаём целиком. Частичный JSON после записи не подтверждает её результат.
      const chunks = [];
      up.on('data', (chunk) => chunks.push(chunk));
      up.once('end', () => {
        if (!up.complete) return fail();
        if (!finish() || res.destroyed) return;
        res.writeHead(up.statusCode, responseHeaders);
        res.end(Buffer.concat(chunks));
      });
    });
    r.end(body.length ? body : undefined);
  });
}

async function readRawBody(req) {
  const len = Number(req.headers['content-length']);
  const max = 32 * 1024 ** 2;
  if (Number.isFinite(len) && len > max) throw new Error('Слишком большой запрос');
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new Error('Слишком большой запрос');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
