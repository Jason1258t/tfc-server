#!/usr/bin/env node
/**
 * OCW сервер «TFC Studio»: независимая служба OpenCode Worker — собственный процесс,
 * конфиг (переменные окружения), health/readiness, auth (ключи OCW, роли admin/worker/site,
 * отдельные от pack-ключей), состояние воркера (worker_snapshot) и сессии (worker_sessions),
 * плюс канал управления работником (gRPC + WebSocket) через command-journal.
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
 *   POST   /dev/command              — команда через gRPC + journal                      admin
 *   GET    /dev/command/:w/:c        — результат из journal (без WS уведомления)          admin
 *   GET    /dev/state/:w             — состояние работника через gRPC GetState            ключ любой роли
 *
 *   POST   /dev/sse/command          — старый HTTP/SSE wrapper → тот же handler/journal   admin
 *   GET    /dev/sse/command/:w/:c    — старый wrapper → тот же journal                    admin
 *   GET    /dev/sse/state/:w         — старый wrapper → gRPC GetState                    ключ любой роли
 *
 * Настройки — переменные окружения (см. .env.example). Запуск: node server.mjs.
 */
import { provisionerReaderGuard } from './lib/provisioner-reader.mjs';
import { openTaskAuthority, openTaskAuthorityPool, TASK_AUTHORITY_HEADER } from './lib/task-authority.mjs';
import http from 'node:http';
import https from 'node:https';
import { createStreams } from './lib/streams.mjs';
import { isController, reconciliationOperation } from './lib/task-reconciliation.mjs';
import { startAdmission, validateAdmission } from './lib/start-admission.mjs';
import { panelIdentity, materialize, panelCommand, commandView } from './lib/panel.mjs';
import fs from 'node:fs';
import { loadConfig } from './lib/config.mjs';
import { openAuth, requireRole } from './lib/auth.mjs';
import { openStore } from './lib/store.mjs';
import { openTaskStore } from './lib/task-store.mjs';
import { openTaskStoreSupabase } from './lib/task-store-supabase.mjs';
import { panelQueue } from './lib/panel-queue.mjs';
import { artifactTransfer } from './lib/task-artifact-transfer.mjs';
import { openTaskStoreTfc } from './lib/task-store-tfc.mjs';
import { openTaskStoreCompatible } from './lib/task-store-compatible.mjs';
import { createTaskApi } from './lib/task-api.mjs';
import { validateAdapterStorage, TASK_ADAPTER_TFC, TASK_ADAPTER_COMPATIBLE } from './lib/config.mjs';
import { openAnalyticsRepo } from './lib/analytics-repo.mjs';
import { openAnalyticsClient } from './lib/analytics-client.mjs';
import { openQualityStore } from './lib/quality-store.mjs';
import { qualityProfile, checkEdgeCases, computeQlocal, qualityGate } from './lib/quality.mjs';
import { DEFAULT_POLICY_VERSION } from './lib/ratings.mjs';
import { eligibilityProfile } from './lib/eligibility.mjs';
import { assessTask } from './lib/assessment.mjs';
import { matrixEntry } from './lib/availability.mjs';
import { health, readiness, setStore, setTaskStore } from './lib/health.mjs';
import { HttpError } from './lib/util.mjs';
import { createStatistics, statisticsProtocol } from './lib/statistics.mjs';
import { createWsServer } from './lib/ws-server.mjs';
import { createIntegration } from './lib/integration.mjs';

const config = loadConfig();
const withdrawKeyId = process.env.OCW_QUEUE_WITHDRAW_ADMIN_ID;
const panelWrites = process.env.OCW_PANEL_WRITES ?? 'open';
if (!['open', 'closed'].includes(panelWrites)) throw Error('Неизвестный OCW_PANEL_WRITES');
function requirePanelWrite() {
  if (panelWrites === 'closed')
    throw new HttpError(409, 'Запись через прямую панель закрыта', { code: 'OCW_DIRECT_CLOSED' });
}
// Валидация adapter/storage при инициализации сервера (не скрытый фоллбэк).
validateAdapterStorage(config);

const auth = openAuth(config.dataDir, { roles: config.roles });
const selectedProvisionerReader = await provisionerReaderGuard(auth, process.env.OCW_PROVISIONER_READER_ID, {
  launcher: process.env.OCW_ADMISSION_KEY_ID,
  controller: process.env.OCW_RECONCILIATION_KEY_ID,
});
const authorityPool = openTaskAuthorityPool(process.env.OCW_TASK_AUTHORITY_POOL_FILE);
if (
  authorityPool &&
  (process.env.OCW_TASK_AUTHORITY_HTTP_FILE !== undefined ||
    process.env.OCW_TASK_AUTHORITY_PEER_HTTP_FILE !== undefined ||
    process.env.OCW_PACK_PAIRED_CONTROLLER_FILE === undefined)
)
  throw Error('Dynamic authority pool requires separate paired mode');
const taskAuthority = authorityPool?.first ?? openTaskAuthority(process.env.OCW_TASK_AUTHORITY_HTTP_FILE);
const peerAuthority = openTaskAuthority(process.env.OCW_TASK_AUTHORITY_PEER_HTTP_FILE);
if (
  peerAuthority &&
  (!taskAuthority ||
    peerAuthority.id !== taskAuthority.id ||
    peerAuthority.tokenSha256 !== taskAuthority.tokenSha256 ||
    peerAuthority.project === taskAuthority.project ||
    process.env.OCW_PACK_PAIRED_CONTROLLER_FILE === undefined)
)
  throw Error('Нужны адресные файлы чтения engineering');
if (
  taskAuthority &&
  ((await auth.list()).some((k) => k.id === taskAuthority.id) || (await auth.hasHash(taskAuthority.tokenSha256)))
)
  throw Error('Нужна отдельная идентичность чтения TaskService');

if (process.env.OCW_PACK_PAIRED_CONTROLLER_FILE !== undefined) {
  const { OCW_ADMISSION_KEY_ID: launcher, OCW_RECONCILIATION_KEY_ID: controller } = process.env;
  const keys = await auth.list();
  if (
    config.tasksAdapter !== TASK_ADAPTER_TFC ||
    !taskAuthority ||
    !launcher ||
    !controller ||
    launcher === controller ||
    !keys.some((k) => k.id === launcher && k.role === 'worker' && !k.exp) ||
    !keys.some((k) => k.id === controller && k.role === 'site' && !k.exp)
  )
    throw Error('Для парного режима нужны отдельные ключи запуска, сверки и чтения квитанций');
}

const store = openStore(config.dataDir);
const statistics = createStatistics(config.dataDir);
const streams = createStreams(store);
const identity = (req) => panelIdentity(req, config, auth);
setStore(store);

// TaskService v1: выбор источника при развёртывании конфигурацией (adapter/storage), не динамически.
// adapter=tfc — внешний адаптер pack-server (TFC dev tracker), storage не применим.
// adapter=builtin — встроенное хранилище sqlite|supabase.
// adapter=compatible — заглушка контракта для тестов (must-capabilities отсутствуют → отказ при инициализации).
let taskStore;
if (config.tasksAdapter === TASK_ADAPTER_TFC) {
  if (!config.packBase || !config.packToken) {
    throw new Error('adapter=tfc требует OCW_PACK_BASE и OCW_PACK_TOKEN');
  }
  taskStore = openTaskStoreTfc({
    packBase: config.packBase,
    packToken: config.packToken,
    queueTokenFile: process.env.OCW_PACK_QUEUE_TOKEN_FILE,
    transferArtifacts: Boolean(process.env.OCW_ARTIFACT_TOKEN_SHA256),
    pairedTokenFile: process.env.OCW_PACK_PAIRED_CONTROLLER_FILE,
    admissionTokenFile: process.env.OCW_PACK_ADMISSION_TOKEN_FILE,
    authorityTokenFile: process.env.OCW_PACK_AUTHORITY_TOKEN_FILE,
    workspace: config.tasksAdapter === TASK_ADAPTER_TFC ? 'pack' : 'pack',
    project: 'pack',
  });
} else if (config.tasksAdapter === TASK_ADAPTER_COMPATIBLE) {
  // compatible adapter — заглушка контракта для тестов; must capability поддерживаются, may → unsupported.
  taskStore = openTaskStoreCompatible({});
} else {
  // builtin: sqlite | supabase
  if (config.tasksStorage === 'supabase') {
    if (!config.tasksSupabaseUrl || !config.tasksSupabaseServiceRoleKey) {
      throw new Error(
        'OCW_TASKS_STORAGE=supabase требует OCW_TASKS_SUPABASE_URL и OCW_TASKS_SUPABASE_SERVICE_ROLE_KEY',
      );
    }
    taskStore = openTaskStoreSupabase({
      supabaseUrl: config.tasksSupabaseUrl,
      serviceRoleKey: config.tasksSupabaseServiceRoleKey,
      busyTimeoutMs: config.tasksBusyTimeoutMs,
    });
  } else {
    // TaskService v1 builtin/sqlite — отдельный экземпляр подключения к тому же dev.db.
    taskStore = openTaskStore(config.dataDir, { busyTimeoutMs: config.tasksBusyTimeoutMs });
  }
}
setTaskStore(taskStore);

// Аналитический репозиторий (Supabase + bounded local outbox).
// Не блокирует task flow: при отсутствии credentials — отключен или outbox с честным статусом.
let analyticsRepo = null;
if (config.analyticsEnabled) {
  analyticsRepo = openAnalyticsRepo({
    enabled: config.analyticsEnabled,
    supabaseUrl: config.analyticsSupabaseUrl,
    serviceRoleKey: config.analyticsSupabaseServiceRoleKey,
    outboxDir: config.analyticsOutboxDir,
    outboxMaxSize: config.analyticsOutboxMaxSize,
    retryMax: config.analyticsRetryMax,
    retryBackoffMs: config.analyticsRetryBackoffMs,
  });
}

// Аналитический клиент чтения (Supabase, только безопасные view/агрегаты, service-role на сервере).
// service-role ключ не попадает в браузер — сервер делает запрос от своего имени.
let analyticsClient = null;
if (config.analyticsSupabaseUrl && config.analyticsSupabaseServiceRoleKey) {
  analyticsClient = openAnalyticsClient({
    supabaseUrl: config.analyticsSupabaseUrl,
    serviceRoleKey: config.analyticsSupabaseServiceRoleKey,
  });
}

// Хранилище качества (#761 Supabase: evidence, прогоныベンчмарков, агрегаты, policy).
let qualityStore = null;
if (config.analyticsSupabaseUrl && config.analyticsSupabaseServiceRoleKey) {
  qualityStore = openQualityStore({
    supabaseUrl: config.analyticsSupabaseUrl,
    serviceRoleKey: config.analyticsSupabaseServiceRoleKey,
    project: config.analyticsProject ?? 'ocw',
  });
}

// Сброс неистёкших claim при старте сервера (§3.3/§5.6 TaskService v1).
const resetCount = config.tasksAdapter === TASK_ADAPTER_TFC ? 0 : await taskStore.resetClaimsOnStart();
if (resetCount) console.log(`Сброшено claim при старте: ${resetCount}`);

// TaskService v1 HTTP API (create/read/list/update/revision, чек-лист, журнал, docs, artifacts, очередь/зависимости).
const taskApi = createTaskApi({ taskStore, _config: config });

// Координация каналов: один writer (journal), gRPC клиент к работнику, WS-обновления.
const integration = createIntegration({
  config,
  onCommandResult: (row) => {
    console.log(`command ${row.workerId}/${row.commandId} → ${row.state} (sv=${row.stateVersion})`);
  },
  onWsEvent: (ev) => {
    if (!ev.applied) {
      console.log(`WS event not applied: ${ev.reason ?? 'unknown'}`);
    }
  },
});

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

async function readJsonBody(req, limit = config.maxBlobSize) {
  const len = Number(req.headers['content-length']);
  const max = Math.min(config.maxBlobSize, limit);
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
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Firebase-AppCheck');
  res.setHeader('Access-Control-Max-Age', '86400');
}

// ---------------------------------------------------------------- маршруты

const transfer = artifactTransfer(taskStore, process.env.OCW_ARTIFACT_TOKEN_SHA256, config.maxBlobSize);
async function handle(req, res) {
  if (selectedProvisionerReader) await selectedProvisionerReader(req);
  if (Object.hasOwn(req.headers, TASK_AUTHORITY_HEADER) || req.url?.startsWith('/task-authority/')) {
    res.setHeader('Cache-Control', 'no-store');
    if (!taskAuthority) throw new HttpError(404, 'Чтение квитанций выключено');
    if (
      [
        'authorization',
        'x-firebase-appcheck',
        'x-ocw-artifact',
        'x-tfc-task-authority',
        'x-tfc-task-admission',
        'x-tfc-reconciliation-authorization',
        'x-tfc-daily-report-authorization',
        'x-tfc-panel-queue',
      ].some((h) => Object.hasOwn(req.headers, h))
    )
      throw new HttpError(403, 'Смешанные полномочия');
    const { ref, closure } = taskAuthority.authorize(req);
    if (typeof taskStore.readAuthority !== 'function')
      throw new HttpError(422, 'Источник задач не поддерживает чтение квитанций');
    const body = await readJsonBody(req, 16384);
    if (
      !body ||
      Object.keys(body).sort().join(',') !== (closure ? 'completionId,kind,request,schema' : 'request,schema') ||
      body.schema !== 1
    )
      throw new HttpError(400, 'Неверный запрос проверки квитанции');
    if (closure && !['stopped', 'terminal', 'unused', 'never-admitted'].includes(body.kind))
      throw new HttpError(400, 'Неверный вид завершения');
    const selectedReader = authorityPool
      ? authorityPool.reader(body.request?.project)
      : body.request?.project === peerAuthority?.project && peerAuthority
        ? peerAuthority
        : taskAuthority;
    if ((authorityPool || selectedReader === peerAuthority) && body.request?.profileId !== 'bounded-engineering-v1')
      throw new HttpError(403, 'Дополнительный reader допускается только для engineering');
    selectedReader.checkRequest(body);
    const result = await taskStore.readAuthority(
      ref,
      closure ? body.kind : 'consumed',
      body.request,
      closure ? body.completionId : undefined,
    );
    res.setHeader('Task-Service-Version', 'v1');
    return json(res, 200, result);
  }
  if (req.headersDistinct.authorization?.some((v) => /^Bearer ocwu_/i.test(v))) {
    res.setHeader('Cache-Control', 'no-store');
    throw new HttpError(403, 'Ключ чтения требует отдельного входа');
  }
  const url = new URL(req.url ?? '/', 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);
  // Служебный ключ не поступает в обычную проверку ключей или Firebase.
  if (parts[0] === 'tasks' && parts[2] === 'artifacts' && parts.length > 3) return transfer(req, res, parts);
  if ('x-ocw-artifact' in req.headers || req.headersDistinct.authorization?.some((v) => /^Bearer ocwa_/i.test(v)))
    throw new HttpError(403, 'Ключ передачи вложений недопустим на этом маршруте');

  if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, health());
  if (req.method === 'GET' && url.pathname === '/ready') return json(res, 200, await readiness());

  if (req.method === 'GET' && url.pathname === '/auth/me') {
    const k = await who(req, 'site');
    return json(res, 200, { id: k.id, name: k.name, role: k.role });
  }

  // ---------------------------------------------------------------- TaskService v1 (builtin/sqlite)
  if (parts[0] === 'tasks') {
    if (parts[1] === 'queue' && ['commands', 'capabilities'].includes(parts[2])) {
      res.setHeader('Cache-Control', 'no-store');
      const result = await panelQueue(req, config, taskStore, requirePanelWrite, readJsonBody);
      res.setHeader('Task-Service-Version', 'v1');
      return json(res, 200, result);
    }
    if (parts[2] === 'withdraw') {
      if (!withdrawKeyId || !/^\/tasks\/[a-f0-9]{32}\/withdraw$/.test(req.url))
        throw new HttpError(404, 'Снятие с очереди недоступно');
      if (req.method !== 'POST') throw new HttpError(405, 'Нужен POST');
      if (
        req.headersDistinct.authorization?.length !== 1 ||
        'x-firebase-appcheck' in req.headers ||
        !/^Bearer ocw_[A-Za-z0-9_-]{43}$/.test(req.headers.authorization ?? '')
      )
        throw new HttpError(403, 'Нужен ключ администратора OCW');
      const actor = await who(req, 'admin');
      if (actor.id !== withdrawKeyId) throw new HttpError(403, 'Нужен назначенный администратор');
      requirePanelWrite();
      const body = await readJsonBody(req);
      // Во время получения тела ключ могли отозвать.
      const current = await who(req, 'admin');
      if (current.id !== withdrawKeyId) throw new HttpError(403, 'Нужен назначенный администратор');
      const result = await taskApi.withdraw(parts[1], body, current, req.headers);
      res.setHeader('Task-Service-Version', 'v1');
      return json(res, 200, result);
    }
    const k = req.method === 'GET' ? { ...(await identity(req)), role: 'site' } : await who(req, 'site'); // аутентификация; роли проверяются внутри taskApi (чтение — любая, запись — admin/worker)
    const method = req.method;
    let reqBody = null;
    if (method === 'POST' || method === 'PATCH') {
      reqBody = await readJsonBody(req);
    }
    const op = reconciliationOperation(parts, method, url.searchParams);
    if (op) {
      const operator = await who(req, 'site');
      if (!isController(operator)) throw new HttpError(403, 'Нужен отдельный ключ контроллера');
      if (!taskStore.reconcile) throw new HttpError(422, 'Источник задач не поддерживает сверку');
      const result = await taskStore.reconcile(op, reqBody);
      res.setHeader('Task-Service-Version', 'v1');
      return json(res, 200, result);
    }
    if (
      method === 'POST' &&
      parts.length === 3 &&
      ['start', 'start-receipt', 'inspect-start', 'reconcile-launch'].includes(parts[2])
    ) {
      const principal = process.env.OCW_ADMISSION_KEY_ID;
      if (
        !(parts[2] === 'inspect-start' && isController(k)) &&
        (!principal || k.role !== 'worker' || principal !== k.id)
      )
        throw new HttpError(403, 'Нужен ключ запуска TaskService');
      if (parts[2] === 'inspect-start') {
        if (!taskStore.lookupAdmission) throw new HttpError(422, 'Источник задач не поддерживает сверку');
        const result = await taskStore.lookupAdmission(decodeURIComponent(parts[1]), reqBody ?? {});
        res.setHeader('Task-Service-Version', 'v1');
        return json(res, 200, { ...result, apiVersion: 'task-service/v1', recoveryOnly: true });
      }
      if (!config.ws.cert || !config.ws.key) throw new HttpError(409, 'Нужен приватный поток WSS');
      const live = await integration.getWorkerState(config.workerId);
      const snapshot = store.snapshot.get();
      if (
        !wsServer?.hasSnapshot(snapshot) ||
        !live.workerEpoch ||
        live.workerEpoch !== snapshot.workerEpoch ||
        live.stateVersion !== snapshot.stateVersion
      )
        throw new HttpError(409, 'Состояние воркера изменилось');
      const result = await startAdmission({
        principal,
        workerId: config.workerId,
        who: k,
        taskStore,
        ref: decodeURIComponent(parts[1]),
        request: reqBody,
        consume: parts[2] === 'reconcile-launch',
        lookupOnly: parts[2] === 'start-receipt',
        snapshot,
      });
      // Пока трекер фиксировал назначение, могла прийти пауза. После записи новую
      // попытку не создаём, а право исполнения выдаём только на актуальной версии.
      const after = await integration.getWorkerState(config.workerId);
      const latest = store.snapshot.get();
      if (
        !wsServer?.hasSnapshot(latest) ||
        after.workerEpoch !== live.workerEpoch ||
        after.stateVersion !== live.stateVersion ||
        latest.workerEpoch !== live.workerEpoch ||
        latest.stateVersion !== live.stateVersion ||
        validateAdmission(latest, config.workerId, reqBody).devId !== result.startReceipt?.devId
      )
        throw new HttpError(409, 'Состояние изменилось при подтверждении назначения');

      res.setHeader('Task-Service-Version', 'v1');
      return json(res, 200, result);
    }
    const result = await taskApi.handle(method, parts, Object.fromEntries(url.searchParams), reqBody, k, req.headers);
    if (result !== null) {
      const [status, responseBody] = result;
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Task-Service-Version': 'v1',
      });
      res.end(JSON.stringify(responseBody));
      return;
    }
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
      console.log(`− ключ OCW ${revoked.id} «${revoked.name}» — ${k.name}`);
      return json(res, 200, { ok: true, revoked });
    }
    throw new HttpError(404, 'Нет такого адреса');
  }

  const route = url.pathname;
  if (req.method === 'GET' && ['/dev/worker/events', '/dev/session'].includes(route)) {
    const k = await identity(req);
    if (k.exp) {
      const expiry = setTimeout(() => res.end(), Math.max(1, Math.min(900000, k.exp * 1000 - Date.now())));
      res.once('close', () => clearTimeout(expiry));
    }
    if (route === '/dev/worker/events') return streams.panelStream(res);
    return streams.siteStream(res, Number(url.searchParams.get('task')), url.searchParams.get('v') === '2');
  }
  if (req.method === 'POST' && route === '/dev/session/log') {
    await identity(req);
    requirePanelWrite();
    return json(res, 200, { request: streams.requestLog((await readJsonBody(req))?.task) });
  }
  if (req.method === 'GET' && route === '/dev/worker/statistics') {
    await identity(req);
    return statistics.respond(res, store.snapshot.get(), url.searchParams.get('workerEpoch'));
  }
  if (req.method === 'GET' && route === '/dev/stats') {
    await identity(req);
    const snapshot = store.snapshot.get();
    if (snapshot?.statisticsProtocol === statisticsProtocol) return statistics.respond(res, snapshot, null, true);
    return json(res, 200, { stats: snapshot?.stats ?? [] });
  }
  if (req.method === 'PUT' && route === '/dev/worker/maintenance') {
    const k = requireRole(await identity(req), 'admin');
    requirePanelWrite();
    const worker = store.snapshot.maintenance(await readJsonBody(req), k);
    streams.publish(worker);
    return json(res, 200, { worker });
  }
  const action = /^\/dev\/worker\/(?:executors\/([\w-]{1,100})\/)?(pause|resume)$/.exec(route);
  if (req.method === 'POST' && action) {
    const k = requireRole(await identity(req), 'admin');
    requirePanelWrite();
    const row = await panelCommand(
      integration,
      config.workerId,
      await readJsonBody(req),
      k.id,
      action[1] ?? '',
      action[2],
    );
    return json(res, 200, commandView(row));
  }
  const command = /^\/dev\/worker\/commands\/([\w-]{1,128})$/.exec(route);
  if (req.method === 'GET' && command) {
    requireRole(await identity(req), 'admin');
    return json(res, 200, commandView(await integration.reconcileCommand(config.workerId, command[1])));
  }
  // Живой снимок воркера: публикует воркер ключом admin/worker, читают все с ключом
  if (parts[0] === 'dev' && parts[1] === 'worker' && parts.length === 2) {
    if (req.method === 'PUT') {
      const k = await who(req, 'worker');
      requirePanelWrite();
      if (config.ws.cert || config.ws.key) throw new HttpError(409, 'Источник снимков — WSS');
      const body = await readJsonBody(req);
      const worker = store.snapshot.put(body, k);
      streams.publish(worker);
      return json(res, 200, { worker });
    }
    if (req.method === 'GET') {
      await identity(req);
      return json(res, 200, { worker: store.snapshot.get() });
    }
    throw new HttpError(405, 'Метод не поддерживается');
  }

  // Итоги сессий воркера
  if (parts[0] === 'dev' && parts[1] === 'sessions' && parts.length === 3 && req.method === 'GET') {
    await identity(req);
    const task = Number(parts[2]);
    if (!Number.isInteger(task) || task <= 0) throw new HttpError(404, 'Нет такой задачи');
    return json(res, 200, { sessions: store.sessions.list(task) });
  }
  if (parts[0] === 'dev' && parts[1] === 'sessions' && parts.length === 4 && req.method === 'GET') {
    await identity(req);
    const task = Number(parts[2]);
    const attempt = decodeURIComponent(parts[3]);
    if (!Number.isInteger(task) || task <= 0) throw new HttpError(404, 'Нет такой задачи');
    const s = store.sessions.get(task, attempt);
    if (!s) throw new HttpError(404, 'Нет такой сессии');
    if (url.searchParams.get('v') === '2') s.events = s.eventsRaw;
    return json(res, 200, { session: s });
  }

  // ---------------------------------------------------------------- команды (gRPC + journal)

  // Старые адреса принимают один и тот же контракт с теми же правами и журналом.
  if (req.method === 'POST' && ['/dev/command', '/dev/sse/command'].includes(route)) {
    const actor = await who(req, 'admin');
    requirePanelWrite();
    const body = await readJsonBody(req);
    if (body?.workerId !== config.workerId) throw new HttpError(403, 'Чужой воркер');
    if (!['PauseExecutor', 'ResumeExecutor'].includes(body.method))
      throw new HttpError(400, 'Команда не поддерживается');
    if (
      body.executorId !== undefined ||
      (body.payload !== undefined &&
        (!body.payload ||
          typeof body.payload !== 'object' ||
          Array.isArray(body.payload) ||
          Object.keys(body.payload).some((k) => k !== 'executorId')))
    )
      throw new HttpError(400, 'Исполнитель указывается в payload.executorId');
    const executor = body.payload?.executorId ?? '';
    if (typeof executor !== 'string' || !/^[\w-]{0,100}$/.test(executor))
      throw new HttpError(400, 'Некорректный исполнитель');
    if (body.expiresAt !== undefined && (!Number.isSafeInteger(body.expiresAt) || body.expiresAt <= Date.now()))
      throw new HttpError(400, 'Команда истекла');
    const row = await panelCommand(
      integration,
      config.workerId,
      body,
      actor.id,
      executor,
      body.method === 'PauseExecutor' ? 'pause' : 'resume',
      body.expiresAt,
    );
    return json(res, 200, row);
  }
  const receipt = /^\/dev\/(?:sse\/)?command\/([^/]+)\/([\w-]{1,128})$/.exec(route);
  if (req.method === 'GET' && receipt) {
    await who(req, 'admin');
    if (receipt[1] !== config.workerId) throw new HttpError(403, 'Чужой воркер');
    return json(res, 200, await integration.getCommandResult(config.workerId, receipt[2]));
  }
  const state = /^\/dev\/(?:sse\/)?state\/([^/]+)$/.exec(route);
  if (req.method === 'GET' && state) {
    await anyKey(req);
    if (state[1] !== config.workerId) throw new HttpError(403, 'Чужой воркер');
    return json(res, 200, await integration.getWorkerState(config.workerId));
  }

  // ---------------------------------------------------------------- аналитика: приём batch событий
  // POST /analytics/events — запись аналитики генерации. admin/worker — запись; site — не пишет.
  // service-role ключ Supabase не попадает в браузер/раннер/логи.
  if (parts[0] === 'analytics' && parts[1] === 'events' && parts.length === 2 && req.method === 'POST') {
    const _k = await who(req, 'worker'); // admin/worker — запись; site — 403
    const body = await readJsonBody(req);
    if (!analyticsRepo) {
      return json(res, 503, {
        error: 'Аналитика не настроена',
        code: 'ANALYTICS_DISABLED',
        sourceUnavailable: true,
      });
    }
    if (!Array.isArray(body.events)) {
      throw new HttpError(400, 'Тело запроса должно содержать массив events');
    }
    const result = await analyticsRepo.recordBatch(body.events, {
      producerId: body.producerId,
      idempotencyKey: body.idempotencyKey,
    });
    const status = result.outboxFull || result.sourceUnavailable ? 503 : 200;
    return json(res, status, {
      accepted: result.accepted ?? 0,
      skippedDuplicates: result.skippedDuplicates ?? 0,
      errors: result.errors ?? [],
      ...(result.outbox ? { outbox: true, outboxId: result.outboxId } : {}),
      ...(result.disabled ? { disabled: true } : {}),
    });
  }

  // ---------------------------------------------------------------- аналитика: чтение (только разрешённые view/агрегаты)
  // service-role ключ не попадает в браузер — сервер делает запрос от своего имени.
  if (parts[0] === 'analytics' && parts.length === 2 && req.method === 'GET') {
    const _k = await anyKey(req); // чтение — любой ключ OCW
    if (!analyticsClient) {
      return json(res, 503, { error: 'Аналитика не настроена', code: 'ANALYTICS_DISABLED', sourceUnavailable: true });
    }
    const name = parts[1];
    const url = new URL(req.url ?? '/', 'http://x');
    const query = url.searchParams;
    try {
      if (name === 'events') {
        const r = await analyticsClient.readRawEvents(query);
        return json(res, 200, { events: r.rows, total: r.total, nextCursor: r.nextCursor });
      }
      if (name === 'metrics') {
        const r = await analyticsClient.readMetrics(query);
        return json(res, 200, { metrics: r.rows, total: r.total });
      }
      if (name === 'attempts') {
        const r = await analyticsClient.readAttempts(query);
        return json(res, 200, { attempts: r.rows, total: r.total, nextCursor: r.nextCursor });
      }
      if (name === 'sessions') {
        const r = await analyticsClient.readSessions(query);
        return json(res, 200, { sessions: r.rows, total: r.total, nextCursor: r.nextCursor });
      }
      if (name === 'aggregates') {
        const r = await analyticsClient.readAggregates(query);
        return json(res, 200, { aggregates: r.rows, total: r.total });
      }
      if (name === 'policy-versions') {
        const r = await analyticsClient.readPolicyVersions(query);
        return json(res, 200, { policyVersions: r.rows, total: r.total });
      }
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return json(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : e.message, ...e.extra });
    }
    throw new HttpError(404, 'Нет такого адреса аналитики');
  }

  // ---------------------------------------------------------------- качество: импорт внешних evidence
  // POST /quality/evidence — импорт внешних свидетельств (#674 п.1). admin/worker — запись.
  if (parts[0] === 'quality' && parts[1] === 'evidence' && parts.length === 2 && req.method === 'POST') {
    const _k = await who(req, 'worker');
    const body = await readJsonBody(req);
    if (!qualityStore) {
      return json(res, 503, {
        error: 'Хранилище качества не настроено',
        code: 'QUALITY_DISABLED',
        sourceUnavailable: true,
      });
    }
    if (!Array.isArray(body.evidence)) {
      throw new HttpError(400, 'Тело запроса должно содержать массив evidence');
    }
    try {
      const result = await qualityStore.importEvidence(body.evidence, { project: body.project });
      const status = result.code === 'SOURCE_UNAVAILABLE' ? 503 : 200;
      return json(res, status, result);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return json(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : e.message, ...e.extra });
    }
  }

  // GET /quality/evidence — список внешних evidence (#674 п.1). чтение — любой ключ.
  if (parts[0] === 'quality' && parts[1] === 'evidence' && parts.length === 2 && req.method === 'GET') {
    await anyKey(req);
    if (!qualityStore) {
      return json(res, 503, {
        error: 'Хранилище качества не настроено',
        code: 'QUALITY_DISABLED',
        sourceUnavailable: true,
      });
    }
    const url = new URL(req.url ?? '/', 'http://x');
    const q = url.searchParams;
    try {
      const result = await qualityStore.listEvidence({
        model: q.get('model') || undefined,
        version: q.get('version') || undefined,
        benchmark: q.get('benchmark') || undefined,
        limit: q.get('limit') ? Number(q.get('limit')) : 100,
      });
      return json(res, 200, result);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return json(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : e.message, ...e.extra });
    }
  }

  // ---------------------------------------------------------------- качество: прогоныベンчмарков
  // POST /quality/benchmark/run — запись прогона (#674 п.2). admin/worker — запись.
  if (
    parts[0] === 'quality' &&
    parts[1] === 'benchmark' &&
    parts[2] === 'run' &&
    parts.length === 3 &&
    req.method === 'POST'
  ) {
    const _k = await who(req, 'worker');
    const body = await readJsonBody(req);
    if (!qualityStore) {
      return json(res, 503, {
        error: 'Хранилище качества не настроено',
        code: 'QUALITY_DISABLED',
        sourceUnavailable: true,
      });
    }
    try {
      const result = await qualityStore.recordRun(body);
      const status = result.code === 'SOURCE_UNAVAILABLE' ? 503 : 200;
      return json(res, status, result);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return json(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : e.message, ...e.extra });
    }
  }

  // POST /quality/benchmark/results — запись результатов кейсов (#674 п.2). admin/worker — запись.
  if (
    parts[0] === 'quality' &&
    parts[1] === 'benchmark' &&
    parts[2] === 'results' &&
    parts.length === 3 &&
    req.method === 'POST'
  ) {
    const _k = await who(req, 'worker');
    const body = await readJsonBody(req);
    if (!qualityStore) {
      return json(res, 503, {
        error: 'Хранилище качества не настроено',
        code: 'QUALITY_DISABLED',
        sourceUnavailable: true,
      });
    }
    if (!Array.isArray(body.results)) {
      throw new HttpError(400, 'Тело запроса должно содержать массив results');
    }
    try {
      const result = await qualityStore.recordResults(body.results);
      const status = result.code === 'SOURCE_UNAVAILABLE' ? 503 : 200;
      return json(res, status, result);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return json(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : e.message, ...e.extra });
    }
  }

  // GET /quality/benchmark/runs — список прогонов (#674 п.2). чтение — любой ключ.
  if (
    parts[0] === 'quality' &&
    parts[1] === 'benchmark' &&
    parts[2] === 'runs' &&
    parts.length === 3 &&
    req.method === 'GET'
  ) {
    await anyKey(req);
    if (!qualityStore) {
      return json(res, 503, {
        error: 'Хранилище качества не настроено',
        code: 'QUALITY_DISABLED',
        sourceUnavailable: true,
      });
    }
    const url = new URL(req.url ?? '/', 'http://x');
    const q = url.searchParams;
    try {
      const result = await qualityStore.listRuns({
        model: q.get('model') || undefined,
        status: q.get('status') || undefined,
        limit: q.get('limit') ? Number(q.get('limit')) : 50,
      });
      return json(res, 200, result);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return json(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : e.message, ...e.extra });
    }
  }

  // GET /quality/benchmark/results — результаты кейсов (#674 п.2). чтение — любой ключ.
  if (
    parts[0] === 'quality' &&
    parts[1] === 'benchmark' &&
    parts[2] === 'results' &&
    parts.length === 3 &&
    req.method === 'GET'
  ) {
    await anyKey(req);
    if (!qualityStore) {
      return json(res, 503, {
        error: 'Хранилище качества не настроено',
        code: 'QUALITY_DISABLED',
        sourceUnavailable: true,
      });
    }
    const url = new URL(req.url ?? '/', 'http://x');
    const q = url.searchParams;
    try {
      const result = await qualityStore.listResults({
        runId: q.get('runId') || undefined,
        caseId: q.get('caseId') || undefined,
        model: q.get('model') || undefined,
        limit: q.get('limit') ? Number(q.get('limit')) : 100,
      });
      return json(res, 200, result);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return json(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : e.message, ...e.extra });
    }
  }

  // ---------------------------------------------------------------- качество: профиль и gate
  // GET /quality/profile/:model — quality profile по роли (#674 п.4). чтение — любой ключ.
  if (parts[0] === 'quality' && parts[1] === 'profile' && parts.length === 3 && req.method === 'GET') {
    await anyKey(req);
    const model = parts[2];
    const url = new URL(req.url ?? '/', 'http://x');
    const q = url.searchParams;
    const role = q.get('role') || 'code';
    try {
      // Читаем результаты наших кейсов и внешние evidence для модели.
      const qlocalResults = [];
      let qexternalEvidence = [];
      if (qualityStore) {
        try {
          const runs = await qualityStore.listRuns({ model, limit: 5 });
          const latestRun = runs.rows[0];
          if (latestRun) {
            const results = await qualityStore.listResults({ runId: latestRun.run_id, limit: 100 });
            qlocalResults.push(...results.rows);
          }
          const evidence = await qualityStore.listEvidence({ model, limit: 100 });
          qexternalEvidence = evidence.rows;
        } catch {
          // Supabase недоступен — считаем без данных.
        }
      }

      const caseResults = qlocalResults.map((r) => ({
        caseId: r.case_id,
        score: r.score,
        weight: (r._meta && r._meta.weight) ?? 1,
        verdict: r.verdict,
        verified: r._meta ? r._meta.verified !== false : true,
      }));

      const profile = qualityProfile(
        caseResults,
        qexternalEvidence,
        {
          model,
          version: q.get('version') || undefined,
          harness: q.get('harness') || undefined,
          benchmark: q.get('benchmark') || undefined,
        },
        role,
        { rLower: q.get('rLower') ? Number(q.get('rLower')) : null },
      );
      return json(res, 200, profile);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return json(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : e.message, ...e.extra });
    }
  }

  // GET /quality/gate/:model — проверка gate (#674 п.4). чтение — любой ключ.
  if (parts[0] === 'quality' && parts[1] === 'gate' && parts.length === 3 && req.method === 'GET') {
    await anyKey(req);
    const model = parts[2];
    const url = new URL(req.url ?? '/', 'http://x');
    const q = url.searchParams;
    const role = q.get('role') || 'code';
    const rLower = q.get('rLower') ? Number(q.get('rLower')) : null;
    try {
      const qlocalResults = [];
      if (qualityStore) {
        try {
          const runs = await qualityStore.listRuns({ model, limit: 5 });
          const latestRun = runs.rows[0];
          if (latestRun) {
            const results = await qualityStore.listResults({ runId: latestRun.run_id, limit: 100 });
            qlocalResults.push(...results.rows);
          }
        } catch {
          /* Supabase недоступен — без данных. */
        }
      }
      const caseResults = qlocalResults.map((r) => ({
        caseId: r.case_id,
        score: r.score,
        weight: (r._meta && r._meta.weight) ?? 1,
        verdict: r.verdict,
        verified: r._meta ? r._meta.verified !== false : true,
      }));
      const qlocal = computeQlocal(caseResults);
      const gate = qualityGate(qlocal, role, { rLower });
      return json(res, 200, { model, role, qlocal, gate });
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return json(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : e.message, ...e.extra });
    }
  }

  // GET /quality/edge-cases — проверка крайних случаев (#674 п.6). чтение — любой ключ.
  if (parts[0] === 'quality' && parts[1] === 'edge-cases' && parts.length === 2 && req.method === 'GET') {
    await anyKey(req);
    const checks = checkEdgeCases();
    const allOk = checks.every((c) => c.ok);
    return json(res, 200, { allOk, checks, count: checks.length });
  }

  // ---------------------------------------------------------------- рейтинги Q/R/S (#675 подзадача 2)
  // Чтение — любой ключ OCW. JSON-ответы, ошибки — {error, code}.

  // GET /ratings/summary — versioned summary по модели/эндпоинту/профилю.
  if (parts[0] === 'ratings' && parts[1] === 'summary' && parts.length === 2 && req.method === 'GET') {
    await anyKey(req);
    if (!analyticsClient) {
      return json(res, 503, { error: 'Аналитика не настроена', code: 'SOURCE_UNAVAILABLE', sourceUnavailable: true });
    }
    const url = new URL(req.url ?? '/', 'http://x');
    const q = url.searchParams;
    if (!q.has('project')) q.set('project', 'ocw');
    try {
      const r = await analyticsClient.readRatingSnapshots(q);
      return json(res, 200, { snapshots: r.rows, total: r.total, nextCursor: r.nextCursor });
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return json(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : e.message, ...e.extra });
    }
  }

  // GET /ratings/model/:model — последний снимок по модели.
  if (parts[0] === 'ratings' && parts[1] === 'model' && parts.length === 3 && req.method === 'GET') {
    await anyKey(req);
    if (!analyticsClient) {
      return json(res, 503, { error: 'Аналитика не настроена', code: 'SOURCE_UNAVAILABLE', sourceUnavailable: true });
    }
    const url = new URL(req.url ?? '/', 'http://x');
    const q = url.searchParams;
    if (!q.has('project')) q.set('project', 'ocw');
    q.set('model', parts[2]);
    q.set('limit', '1');
    try {
      const r = await analyticsClient.readRatingSnapshots(q);
      return json(res, 200, { snapshot: r.rows[0] ?? null, total: r.total });
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return json(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : e.message, ...e.extra });
    }
  }

  // GET /ratings/endpoint/:endpoint — последний снимок по эндпоинту.
  if (parts[0] === 'ratings' && parts[1] === 'endpoint' && parts.length === 3 && req.method === 'GET') {
    await anyKey(req);
    if (!analyticsClient) {
      return json(res, 503, { error: 'Аналитика не настроена', code: 'SOURCE_UNAVAILABLE', sourceUnavailable: true });
    }
    const url = new URL(req.url ?? '/', 'http://x');
    const q = url.searchParams;
    if (!q.has('project')) q.set('project', 'ocw');
    q.set('endpoint', parts[2]);
    q.set('limit', '1');
    try {
      const r = await analyticsClient.readRatingSnapshots(q);
      return json(res, 200, { snapshot: r.rows[0] ?? null, total: r.total });
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return json(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : e.message, ...e.extra });
    }
  }

  // GET /ratings/profile — последний снимок по профилю (параметр query ?profile=).
  if (parts[0] === 'ratings' && parts[1] === 'profile' && parts.length === 2 && req.method === 'GET') {
    await anyKey(req);
    if (!analyticsClient) {
      return json(res, 503, { error: 'Аналитика не настроена', code: 'SOURCE_UNAVAILABLE', sourceUnavailable: true });
    }
    const url = new URL(req.url ?? '/', 'http://x');
    const q = url.searchParams;
    if (!q.has('project')) q.set('project', 'ocw');
    if (!q.has('profile')) throw new HttpError(400, 'Нужен параметр profile');
    q.set('limit', '1');
    try {
      const r = await analyticsClient.readRatingSnapshots(q);
      return json(res, 200, { snapshot: r.rows[0] ?? null, total: r.total });
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return json(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : e.message, ...e.extra });
    }
  }

  // GET /ratings/policy-version — текущая версия policy (из an_policy_versions или константа по умолчанию).
  if (parts[0] === 'ratings' && parts[1] === 'policy-version' && parts.length === 2 && req.method === 'GET') {
    await anyKey(req);
    const url = new URL(req.url ?? '/', 'http://x');
    const q = url.searchParams;
    if (!q.has('project')) q.set('project', 'ocw');
    let policyVersion = DEFAULT_POLICY_VERSION;
    let source = 'default';
    if (analyticsClient) {
      try {
        const r = await analyticsClient.readPolicyVersions(q);
        if (r.rows.length > 0 && r.rows[0].policy_version) {
          policyVersion = r.rows[0].policy_version;
          source = 'supabase';
        }
      } catch {
        // Supabase недоступен — используем константу по умолчанию.
      }
    }
    return json(res, 200, { policy_version: policyVersion, source, default: DEFAULT_POLICY_VERSION });
  }

  // ---------------------------------------------------------------- eligibility (#675 подзадача 3)
  // GET /eligibility/:model?role=code — профиль пригодности модели к роли.
  // Чтение — любой ключ OCW. Без данных — unverified профиль (не 404, модель не допускается).
  // Если Supabase/analytics недоступен — 503 SOURCE_UNAVAILABLE.
  if (parts[0] === 'eligibility' && parts.length === 2 && req.method === 'GET') {
    await anyKey(req);
    if (!analyticsClient) {
      return json(res, 503, { error: 'Аналитика не настроена', code: 'SOURCE_UNAVAILABLE', sourceUnavailable: true });
    }
    const url = new URL(req.url ?? '/', 'http://x');
    const q = url.searchParams;
    const model = parts[1];
    const role = q.get('role') || 'code';
    if (!q.has('project')) q.set('project', 'ocw');
    q.set('model', model);
    q.set('limit', '1');
    try {
      const r = await analyticsClient.readRatingSnapshots(q);
      const snapshot = r.rows[0] ?? null;

      if (!snapshot) {
        // Нет снимка рейтинга — unverified профиль, модель не допускается.
        const profile = eligibilityProfile({
          q: null,
          r: null,
          s: null,
          volume: null,
          role,
          policyVersion: DEFAULT_POLICY_VERSION,
        });
        return json(res, 200, { model, role, profile, eligible: false });
      }

      // Собираем компоненты из снимка.
      const qOut = snapshot.q ?? null;
      const rOut = snapshot.r ?? null;
      const sOut = snapshot.s ?? null;
      const volumeOut = snapshot.volume ?? null;
      const policyVersion = snapshot.policy_version ?? DEFAULT_POLICY_VERSION;

      const profile = eligibilityProfile({
        q: qOut,
        r: rOut,
        s: sOut,
        volume: volumeOut,
        role,
        policyVersion,
      });
      return json(res, 200, { model, role, profile, eligible: profile.eligible });
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return json(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : e.message, ...e.extra });
    }
  }

  // ---------------------------------------------------------------- маршрутизация (#763)
  // Оценка задачи: кэш-ключ, сложность, профиль, требуемые возможности.
  if (parts[0] === 'route' && parts[1] === 'assess' && parts.length === 2 && req.method === 'GET') {
    await anyKey(req);
    const url = new URL(req.url ?? '/', 'http://x');
    const q = url.searchParams;
    const policyVersion = q.get('policyVersion') || 'ocw-routing/v1';
    const task = {
      id: q.get('taskId') || undefined,
      project: q.get('project') || undefined,
      revision: q.get('revision') || undefined,
      criteria: {
        complexity: q.get('complexity') || undefined,
        vision: q.get('vision') === 'true' ? true : q.get('vision') === 'false' ? false : undefined,
        toolUse: q.get('toolUse') === 'true' ? true : q.get('toolUse') === 'false' ? false : undefined,
        research: q.get('research') === 'true' ? true : q.get('research') === 'false' ? false : undefined,
        contextSize: q.get('contextSize') ? Number(q.get('contextSize')) : undefined,
      },
      kind: q.get('kind') || undefined,
    };
    try {
      const result = assessTask(task, { policyVersion });
      return json(res, 200, result);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return json(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : e.message, ...e.extra });
    }
  }

  // Одна запись матрицы доступности model×gateway×executor×taskProfile.
  if (parts[0] === 'route' && parts[1] === 'availability' && parts.length === 2 && req.method === 'GET') {
    await anyKey(req);
    const url = new URL(req.url ?? '/', 'http://x');
    const q = url.searchParams;
    const policyVersion = q.get('policyVersion') || 'ocw-routing/v1';
    const visionRequired = q.get('visionRequired') === 'true';
    const supportsVision =
      q.get('supportsVision') === 'true' ? true : q.get('supportsVision') === 'false' ? false : undefined;
    const harnessRequired = q.get('harnessRequired') || undefined;
    const supportsHarness = q.get('supportsHarness') || undefined;
    const maxContextTokens = q.get('maxContextTokens') ? Number(q.get('maxContextTokens')) : undefined;
    const contextTokens = q.get('contextTokens') ? Number(q.get('contextTokens')) : undefined;
    const providerBlocked = q.get('providerBlocked') === 'true';
    const gatewayDown = q.get('gatewayDown') === 'true';
    const fresh = q.get('fresh') === 'true' ? true : q.get('fresh') === 'false' ? false : undefined;
    const freshnessTTL = q.get('freshnessTTL') ? Number(q.get('freshnessTTL')) : undefined;
    const measuredAt = q.get('measuredAt') ? Number(q.get('measuredAt')) : undefined;
    const quotaRemaining = q.get('quotaRemaining') ? Number(q.get('quotaRemaining')) : undefined;
    const quotaLimit = q.get('quotaLimit') ? Number(q.get('quotaLimit')) : undefined;
    const quotaResetsAt = q.get('quotaResetsAt') ? Number(q.get('quotaResetsAt')) : undefined;
    const concurrencyUsed = q.get('concurrencyUsed') ? Number(q.get('concurrencyUsed')) : undefined;
    const concurrencyLimit = q.get('concurrencyLimit') ? Number(q.get('concurrencyLimit')) : undefined;
    const disabledByAdmin = q.get('disabledByAdmin') === 'true';
    try {
      const entry = matrixEntry({
        model: q.get('model') || undefined,
        gateway: q.get('gateway') || undefined,
        executor: q.get('executor') || undefined,
        taskProfile: q.get('taskProfile') || 'code',
        capabilityInput: {
          model: q.get('model') || undefined,
          gateway: q.get('gateway') || undefined,
          executor: q.get('executor') || undefined,
          taskProfile: q.get('taskProfile') || 'code',
          visionRequired,
          supportsVision,
          toolsRequired: q.get('toolsRequired') ? String(q.get('toolsRequired')).split(',') : [],
          supportsTools: q.get('supportsTools') ? String(q.get('supportsTools')).split(',') : [],
          harnessRequired,
          supportsHarness,
          maxContextTokens,
          contextTokens,
          providerBlocked,
          gatewayDown,
        },
        availabilityInput: {
          model: q.get('model') || undefined,
          gateway: q.get('gateway') || undefined,
          executor: q.get('executor') || undefined,
          taskProfile: q.get('taskProfile') || 'code',
          quotaRemaining,
          quotaLimit,
          quotaResetsAt,
          concurrencyUsed,
          concurrencyLimit,
          fresh,
          freshnessTTL,
          measuredAt,
          disabledByAdmin,
        },
        policyVersion,
      });
      return json(res, 200, entry);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return json(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : e.message, ...e.extra });
    }
  }

  throw new HttpError(404, 'Нет такого адреса');
}

const server = http.createServer((req, res) => {
  const authorityRequest =
    Object.hasOwn(req.headers, TASK_AUTHORITY_HEADER) ||
    req.url?.startsWith('/task-authority/') ||
    req.headersDistinct.authorization?.some((v) => /^Bearer ocwu_/i.test(v));
  if (!authorityRequest) cors(req, res);
  if (!authorityRequest && req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }
  handle(req, res).catch((e) => {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    if (res.headersSent) return res.destroy();
    if (!req.complete) res.setHeader('Connection', 'close');
    json(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : e.message, ...e.extra });
  });
});

server.listen(config.port, config.host, async () => {
  const s = store.stats();
  const r = await readiness();
  console.log(
    `OCW сервер: http://${config.host}:${server.address().port}, данные — ${config.dataDir}, ` +
      `снимков ${s.snapshots}, сессий ${s.sessions}, задач ${r.taskStore?.tasks ?? 'недоступно'}`,
  );
  if (!r.ok) console.warn(`OCW сервер не готов к приёму запросов: ${r.error}`);
  if (!(await auth.list()).some((k) => k.role === 'admin'))
    console.warn(
      'Нет ни одного ключа администратора OCW. Создайте: node cli.mjs key add <имя> --role admin (DATA_DIR=<папка>)',
    );
});

// ---------------------------------------------------------------- WSS endpoint для потока событий воркера

// Отдельный HTTPS (WSS) сервер — только если заданы сертификат и ключ.
// WS бизнес-команды (pause/cancel/retry/config) не принимаются через поток (ws-server → 409/POLICY_VIOLATION);
// все команды идут через HTTP /dev/command (один writer, journal).
let wssServer = null;
let wsServer = null;
if (config.ws.cert && config.ws.key) {
  try {
    const tlsOpts = {
      cert: fs.readFileSync(config.ws.cert),
      key: fs.readFileSync(config.ws.key),
    };
    wssServer = https.createServer(tlsOpts);
    wsServer = createWsServer({
      server: wssServer,
      config: {
        wsHost: config.ws.host,
        workerKey: config.ws.workerKey,

        heartbeatMs: config.ws.heartbeatMs,
        heartbeatTimeoutMs: config.ws.heartbeatTimeoutMs,
        maxMessageSize: config.ws.maxMessageSize,
      },
      store,
      statistics,
      snapshot: () => store.snapshot.get(),
      onConnect: streams.workerStream,
      emitEvent: (env) => materialize(env, store, streams, config.workerId),
    });
    wssServer.listen(config.ws.port, config.ws.host, () => {
      console.log(`OCW WSS: wss://${config.ws.host}:${config.ws.port}/ocw/events (сертификат ${config.ws.cert})`);
    });
  } catch (e) {
    console.warn(`Не удалось запустить WSS сервер: ${e.message}`);
  }
} else {
  console.warn(
    'OCW_WS_CERT и OCW_WS_KEY не заданы — WSS endpoint не поднимается. ' +
      'Для тестов сгенерируйте самоподписанный сертификат (см. подзадачу #12 тест).',
  );
}

export { wssServer, wsServer, integration };
