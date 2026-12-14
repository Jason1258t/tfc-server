/**
 * Временный compatibility proxy: pack server → OCW server для маршрутов /dev/*.
 * pack server больше не владеет worker_snapshot / worker_sessions — они живут в OCW сервере.
 * Все запросы /dev/* перенасляются туда, пока прокси включён (OCW_PROXY_BASE_URL).
 *
 * Срок удаления: после того как клиент/воркер переключатся на конфигурацию OCW сервера
 * и compatibility больше не нужен — удалить этот файл и OCW_PROXY_BASE_URL из pack server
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

  return new Promise((resolve) => {
    const r = http.request(
      target,
      {
        method: req.method,
        headers,
        timeout: 10_000,
      },
      (up) => {
        const respChunks = [];
        up.on('data', (c) => respChunks.push(c));
        up.on('end', () => {
          const buf = Buffer.concat(respChunks);
          res.writeHead(up.statusCode, {
            'Content-Type': up.headers['content-type'] ?? 'application/json',
            'Cache-Control': 'no-store',
            'Access-Control-Allow-Origin': req.headers.origin ?? '*',
            'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
            'Access-Control-Allow-Headers': 'Authorization, Content-Type',
            ...(up.headers['access-control-expose-headers']
              ? { 'Access-Control-Expose-Headers': up.headers['access-control-expose-headers'] }
              : {}),
          });
          res.end(buf);
          resolve(true);
        });
      },
    );
    r.on('error', (e) => {
      res.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: `OCW сервер недостижим: ${e.message}` }));
      resolve(true);
    });
    r.on('timeout', () => {
      r.destroy(new Error('таймаут OCW сервера'));
    });
    if (body.length) r.write(body);
    r.end();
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
