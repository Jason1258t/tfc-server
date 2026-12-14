#!/usr/bin/env node
/**
 * OCW сервер «TFC Studio»: независимая служба OpenCode Worker — собственный процесс,
 * конфиг (переменные окружения), health/readiness, auth (ключи OCW, роли admin/worker/site,
 * отдельные от pack-ключей), состояние воркера (worker_snapshot) и сессии (worker_sessions).
 * Без runtime-зависимости от pack server.
 *
 *   GET    /health                   — жив ли (без ключа)
 *   GET    /ready                    — готов принимать запросы (без ключа)
 *   GET    /auth/me                  — имя, id и роль текущего OCW ключа (ключ любой роли)
 *   POST   /admin/keys               — { name, role } → { id, name, role, key }          admin
 *   GET    /admin/keys               — ключи (без самих ключей)                           admin
 *   DELETE /admin/keys/:id           — отозвать ключ                                      admin
 *   PUT    /dev/worker               — снимок состояния воркера (опубликован воркером)     admin/worker
 *   GET    /dev/worker               — снимок для сайта (null, пока не публиковал)        ключ любой роли
 *   GET    /dev/sessions/:task       — итоги попыток сессий задачи                        ключ любой роли
 *   GET    /dev/sessions/:task/:attempt — одна сессия с событиями                        ключ любой роли
 *
 * Настройки — переменные окружения (см. .env.example). Запуск: node server.mjs.
 */
import http from 'node:http';
import path from 'node:path';
import { loadConfig } from './lib/config.mjs';
import { openAuth, requireRole } from './lib/auth.mjs';
import { openStore } from './lib/store.mjs';
import { health, readiness, setStore } from './lib/health.mjs';
import { HttpError } from './lib/util.mjs';

const config = loadConfig();
const auth = openAuth(config.dataDir, { roles: config.roles });
const store = openStore(config.dataDir, {
  packDataDir: config.packDataDir ?? path.join(config.dataDir, '..', 'pack-server', 'data'),
});
setStore(store);

// ---------------------------------------------------------------- доступ

/** Кто пришёл: { id, name, role } или 401 */
async function who(req, role) {
  const m = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '');
  if (!m) throw new HttpError(401, `Нужен ключ OCW: Authorization: Bearer <ключ> (роли: ${config.roles.join(', ')})`);
  const k = await auth.check(`Bearer ${m[1]}`);
  if (!k) throw new HttpError(401, 'Неизвестный ключ OCW');
  return requireRole(k, role);
}

/** Чтение anyone (сайт, ключ любой роли) */
async function anyKey(req) {
  const k = await auth.check(req.headers.authorization);
  if (!k) throw new HttpError(401, 'Нужен ключ OCW: Authorization: Bearer <ключ>');
  return k;
}

// ---------------------------------------------------------------- HTTP helpers

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req) {
  const len = Number(req.headers['content-length']);
  const max = config.maxBlobSize;
  if (Number.isFinite(len) && len > max) throw new HttpError(413, 'Слишком большой запрос');
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new HttpError(413, 'Слишком большой запрос');
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
  } catch {
    throw new HttpError(400, 'Тело запроса — не JSON');
  }
}

function cors(req, res) {
  const origin = req.headers.origin;
  const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin ?? '');
  if (!origin || !(local || config.origins.includes(origin))) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

// ---------------------------------------------------------------- маршруты

async function handle(req, res) {
  const url = new URL(req.url ?? '/', 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);

  if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, health());
  if (req.method === 'GET' && url.pathname === '/ready') return json(res, 200, await readiness());

  if (req.method === 'GET' && url.pathname === '/auth/me') {
    const k = await who(req, 'site');
    return json(res, 200, { id: k.id, name: k.name, role: k.role });
  }

  // Ключи OCW (администратор)
  if (parts[0] === 'admin' && parts[1] === 'keys') {
    const k = await who(req, 'admin');
    if (parts.length === 2 && req.method === 'GET') return json(res, 200, { keys: await auth.list() });
    if (parts.length === 2 && req.method === 'POST') {
      const body = await readJsonBody(req);
      const added = await auth.add(body?.name, body?.role ?? 'site', k.name);
      console.log(`+ ключ OCW ${added.id} «${added.name}» (${added.role}) — ${k.name}`);
      return json(res, 201, added);
    }
    if (parts.length === 3 && req.method === 'DELETE') {
      const revoked = await auth.revoke(parts[2]);
      console.log(`− ключ OCW ${revoked.id} «${revoked.name}» (${revoked.role}) — ${k.name}`);
      return json(res, 200, { ok: true, revoked });
    }
    throw new HttpError(404, 'Нет такого адреса');
  }

  // Живой снимок воркера: публикует воркер ключом admin/worker, читают все с ключом
  if (parts[0] === 'dev' && parts[1] === 'worker' && parts.length === 2) {
    if (req.method === 'PUT') {
      const k = await who(req, 'worker');
      const body = await readJsonBody(req);
      return json(res, 200, { worker: store.snapshot.put(body, k) });
    }
    if (req.method === 'GET') {
      await anyKey(req);
      return json(res, 200, { worker: store.snapshot.get() });
    }
    throw new HttpError(405, 'Метод не поддерживается');
  }

  // Итоги сессий воркера
  if (parts[0] === 'dev' && parts[1] === 'sessions' && parts.length === 3 && req.method === 'GET') {
    await anyKey(req);
    const task = Number(parts[2]);
    if (!Number.isInteger(task) || task <= 0) throw new HttpError(404, 'Нет такой задачи');
    return json(res, 200, { sessions: store.sessions.list(task) });
  }
  if (parts[0] === 'dev' && parts[1] === 'sessions' && parts.length === 4 && req.method === 'GET') {
    await anyKey(req);
    const task = Number(parts[2]);
    const attempt = parts[3];
    if (!Number.isInteger(task) || task <= 0) throw new HttpError(404, 'Нет такой задачи');
    const s = store.sessions.get(task, attempt);
    if (!s) throw new HttpError(404, 'Нет такой сессии');
    return json(res, 200, { session: s });
  }

  throw new HttpError(404, 'Нет такого адреса');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    if (res.headersSent) return res.destroy();
    if (!req.complete) res.setHeader('Connection', 'close');
    json(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : e.message, ...e.extra });
  });
  if (req.method === 'OPTIONS') {
    cors(req, res);
    res.writeHead(204);
    return res.end();
  }
  cors(req, res);
});

server.listen(config.port, config.host, async () => {
  const s = store.stats();
  console.log(
    `OCW сервер: http://${config.host}:${config.port}, данные — ${config.dataDir}, ` +
      `снимков ${s.snapshots}, сессий ${s.sessions}`,
  );
  const r = await readiness();
  if (!r.ok) console.warn(`OCW сервер не готов к приёму запросов: ${r.error}`);
  if (!(await auth.list()).some((k) => k.role === 'admin'))
    console.warn(
      'Нет ни одного ключа администратора OCW. Создайте: node cli.mjs key add <имя> --role admin (DATA_DIR=<папка>)',
    );
});
