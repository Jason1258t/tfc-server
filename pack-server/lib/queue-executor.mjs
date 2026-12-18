import http from 'node:http';
import { HttpError } from './util.mjs';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const TARGETS = new Set(['shared', 'main', 'freellmapi']);
const FIELDS = ['devId', 'queueGeneration', 'expectedRevision', 'executorId', 'requestId'];
const safe = (value, min) => Number.isSafeInteger(value) && value >= min;
const bad = (message) => new HttpError(400, message);
const unavailable = () => new HttpError(503, 'Перенос между исполнителями недоступен');

// Зарезервированный префикс узнаём до нормализации пути, чтобы не отдать ошибку старому прокси.
export function isQueueExecutorNamespace(raw, pathname) {
  return [raw.split('?')[0], pathname].some((candidate) => {
    const stack = [];
    for (const rawPart of candidate.split(/[\\/]/)) {
      let part = rawPart;
      try {
        part = decodeURIComponent(rawPart);
      } catch {
        /* Некорректный путь отвергнет точный парсер. */
      }
      if (!part || part === '.') continue;
      if (part === '..') stack.pop();
      else stack.push(part);
      if (stack.length === 3 && stack[0] === 'dev' && stack[1] === 'worker' && stack[2] === 'queue') return true;
    }
    return false;
  });
}

export function parseQueueExecutorPath(req) {
  const match = /^\/dev\/worker\/queue\/([^/]+)\/executor$/.exec(req.url ?? '');
  if (!match || !['PUT', 'OPTIONS'].includes(req.method)) throw new HttpError(404, 'Нет такого адреса');
  if (!UUID.test(match[1])) throw bad('Некорректный ID записи очереди');
  return match[1];
}

export function parseQueueExecutorBody(body) {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).length !== FIELDS.length ||
    !FIELDS.every((k) => Object.hasOwn(body, k)) ||
    !safe(body.devId, 1) ||
    !safe(body.queueGeneration, 1) ||
    !safe(body.expectedRevision, 0) ||
    !TARGETS.has(body.executorId) ||
    typeof body.requestId !== 'string' ||
    !UUID.test(body.requestId)
  )
    throw bad('Некорректная команда переноса');
  return Object.fromEntries(FIELDS.map((k) => [k, body[k]]));
}

function validateReceipt(out, queueId, input) {
  const { devId, queueGeneration, executorId, requestId, expectedRevision } = input;
  if (
    out?.ok !== true ||
    out.queueId !== queueId ||
    out.devId !== devId ||
    out.queueGeneration !== queueGeneration ||
    out.executorId !== executorId ||
    out.requestId !== requestId ||
    !safe(out.queueAssignmentRev, expectedRevision) ||
    out.queueAssignmentRev - expectedRevision > 1
  )
    throw unavailable();
  return {
    ok: true,
    queueId,
    devId,
    queueGeneration,
    executorId,
    queueAssignmentRev: out.queueAssignmentRev,
    requestId,
  };
}

export function relayQueueExecutor(queueId, input) {
  if (typeof queueId !== 'string' || !UUID.test(queueId)) throw bad('Некорректный ID записи очереди');
  const body = parseQueueExecutorBody(input);
  const token = process.env.WORKER_CONTROL_TOKEN;
  const port = Number(process.env.WORKER_CONTROL_PORT || 8790);
  if (!token || /[^\x21-\x7e]/.test(token) || !Number.isInteger(port) || port < 1 || port > 65_535) throw unavailable();
  const data = Buffer.from(JSON.stringify(body));
  const upstreamErrors = new Map([
    [400, 'Воркер не принял команду переноса'],
    [403, 'Воркер не разрешил перенести запись'],
    [404, 'Запись очереди или исполнитель не найдены'],
    [409, 'Запись очереди изменилась или недоступна для переноса'],
  ]);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: process.env.WORKER_CONTROL_HOST || '127.0.0.1',
        port,
        path: `/queue/${queueId}/executor`,
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': data.length,
        },
        timeout: 10_000,
      },
      (res) => {
        let bytes = 0;
        const chunks = [];
        res.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > 16_384) return req.destroy(new Error('worker response too large'));
          chunks.push(chunk);
        });
        res.on('error', () => reject(unavailable()));
        res.on('end', () => {
          if (upstreamErrors.has(res.statusCode))
            return reject(new HttpError(res.statusCode, upstreamErrors.get(res.statusCode)));
          if (res.statusCode !== 200) return reject(unavailable());
          try {
            return resolve(validateReceipt(JSON.parse(Buffer.concat(chunks).toString('utf8')), queueId, body));
          } catch {
            return reject(unavailable());
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('worker transfer timeout')));
    req.on('error', () => reject(unavailable()));
    req.end(data);
  });
}
