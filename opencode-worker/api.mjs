import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { parseTaskText } from './store.mjs';
// update() здесь больше не вызывается: само обновление выполняет внешний процесс,
// иначе systemctl restart той же службы обрывал бы HTTP-ответ.
import { createUpdateJob, readUpdateJob } from './update.mjs';

function authorised(header, token) {
  const actual = Buffer.from(header ?? '');
  const expected = Buffer.from(`Bearer ${token}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
async function body(req) {
  let size = 0;
  const parts = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 70000) throw Object.assign(new Error('Запрос слишком большой'), { statusCode: 413 });
    parts.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString() || '{}');
  } catch {
    throw new Error('Неверный JSON');
  }
}
export function createApi(worker) {
  const { config, store } = worker;
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const reply = (code, value) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(value));
    };
    if (!authorised(req.headers.authorization, config.token)) return reply(401, { error: 'Нужен Bearer token' });
    // Браузерный доступ появится отдельным этапом вместе с интерфейсом сайта.
    if (req.headers.origin) return reply(403, { error: 'Запросы из браузера пока отключены' });
    try {
      const url = new URL(req.url, 'http://localhost');
      const parts = url.pathname.split('/').filter(Boolean);
      if (req.method === 'GET') {
        if (url.pathname === '/status') return reply(200, worker.status());
        if (url.pathname === '/resources') return reply(200, worker.resources());
        if (url.pathname === '/model') return reply(200, worker.modelState());
        if (url.pathname === '/tasks') {
          const status = url.searchParams.get('status');
          return reply(
            200,
            store.list().filter((t) => !status || status.split(',').includes(t.status)),
          );
        }
        if (parts[0] === 'tasks' && parts.length === 2) return reply(200, store.get(parts[1]));
        if (parts[0] === 'tasks' && parts.length === 3 && parts[2] === 'logs') {
          const attempt = url.searchParams.get('attempt');
          return reply(
            200,
            worker.logs(parts[1], {
              attempt: attempt === null ? null : Number(attempt),
              offset: Number(url.searchParams.get('offset') ?? 0),
              limit: Number(url.searchParams.get('limit') ?? 262144),
              filter: url.searchParams.get('filter'),
              stream: url.searchParams.get('stream') ?? 'output',
            }),
          );
        }
        if (parts[0] === 'tasks' && parts.length === 3 && parts[2] === 'diagnose')
          return reply(200, await worker.diagnose(parts[1]));
        if (parts[0] === 'tasks' && parts.length === 3 && parts[2] === 'diff') {
          const attempt = url.searchParams.get('attempt');
          return reply(200, await worker.diff(parts[1], attempt === null ? null : Number(attempt)));
        }
        if (parts[0] === 'admin' && parts[1] === 'update' && parts.length === 3) {
          // Job-запись читается с диска: результат туда пишет внешний процесс после рестарта службы.
          const job = await readUpdateJob({ jobId: parts[2], controlDir: config.stateDir });
          if (!job) return reply(404, { error: 'Job не найден' });
          return reply(200, job);
        }
      }
      if (req.method === 'POST') {
        if (url.pathname === '/tasks') {
          const data = await body(req);
          if (!Object.hasOwn(config.projects, data.project ?? '')) throw new Error('Неизвестный project');
          // Задача очереди живёт в dev-трекере (статус queued): сначала помечаем её там, потом запись локально
          const devId = parseTaskText(data.text);
          if (worker.tracker) {
            try {
              await worker.tracker.queue(devId, 'Постановка в очередь воркера');
            } catch (e) {
              throw Object.assign(new Error(`Трекер не принял задачу в очередь: ${e.message}`), { statusCode: 409 });
            }
          }
          return reply(201, store.add(data.project, data.text));
        }
        if (url.pathname === '/pause' || url.pathname === '/resume') {
          store.pause(url.pathname === '/pause');
          return reply(200, worker.status());
        }
        if (url.pathname === '/model/check') {
          await worker.ensureModel({ force: true });
          return reply(200, worker.modelState());
        }
        if (url.pathname === '/admin/update') {
          const data = await body(req);
          if (!data || typeof data !== 'object' || Array.isArray(data)) {
            throw Object.assign(new Error('Тело запроса должно быть JSON-объектом'), { statusCode: 400 });
          }
          if (typeof data.revision !== 'string' || !/^[0-9a-f]{40}$/i.test(data.revision)) {
            throw Object.assign(new Error('revision должен быть полным 40-значным SHA коммита (0-9a-f)'), {
              statusCode: 400,
            });
          }
          const timeout = data.timeout ?? 60;
          if (!Number.isInteger(timeout) || timeout <= 0) {
            throw Object.assign(new Error('timeout должен быть целым положительным числом секунд'), {
              statusCode: 400,
            });
          }
          // Только регистрируем намерение: само обновление и рестарт службы
          // выполняет внешний процесс, HTTP-ответ не ждёт его завершения.
          const job = await createUpdateJob({ revision: data.revision, timeout, controlDir: config.stateDir });
          return reply(202, { jobId: job.jobId, status: 'accepted', revision: job.revision, timeout: job.timeout });
        }
        if (parts[0] === 'tasks' && parts.length === 3) {
          if (parts[2] === 'cancel') return reply(200, await worker.cancel(parts[1]));
          if (parts[2] === 'retry') {
            const data = await body(req);
            if (!data || typeof data !== 'object' || (data.resume !== undefined && typeof data.resume !== 'boolean'))
              throw new Error('resume должен быть boolean');
            if (data.force !== undefined && typeof data.force !== 'boolean')
              throw new Error('force должен быть boolean');
            return reply(
              200,
              await worker.retry(parts[1], { resume: data.resume === true, force: data.force === true }),
            );
          }
          if (parts[2] === 'export') {
            const data = await body(req);
            const number = Number(data?.attempt ?? 0) || null;
            return reply(
              200,
              await worker.export(parts[1], number, { out: data?.out, includeArchive: data?.includeArchive === true }),
            );
          }
          if (parts[2] === 'restore') {
            const data = await body(req);
            const number = Number(data?.attempt ?? 0) || null;
            return reply(200, await worker.restore(parts[1], number));
          }
        }
      }
      reply(404, { error: 'Маршрут не найден' });
    } catch (e) {
      reply(e.statusCode ?? 400, { error: e.message });
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.timeout = 120000;
  return server;
}
