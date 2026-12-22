/**
 * Конфиг OCW сервера — только переменные окружения, без runtime-зависимости от pack server.
 * pack-ключи не используются: у OCW сервера свои ключи (lib/auth.mjs), свои роли (admin/worker/site).
 */
import path from 'node:path';
import { HttpError } from './util.mjs';

const ROLES = ['admin', 'worker', 'site'];

/** Допустимые значения adapter. */
export const TASK_ADAPTER_BUILTIN = 'builtin';
export const TASK_ADAPTER_TFC = 'tfc';
export const TASK_ADAPTER_COMPATIBLE = 'compatible';
export const TASK_ADAPTERS = new Set([TASK_ADAPTER_BUILTIN, TASK_ADAPTER_TFC, TASK_ADAPTER_COMPATIBLE]);

/** Допустимые значения storage (только для adapter=builtin). */
export const TASK_STORAGE_SQLITE = 'sqlite';
export const TASK_STORAGE_SUPABASE = 'supabase';
export const TASK_STORAGE = new Set([TASK_STORAGE_SQLITE, TASK_STORAGE_SUPABASE]);

/** Код ошибки конфигурации адаптера/хранилища (§1.11, §6.5). */
export const INVALID_ADAPTER_OR_STORAGE = 'INVALID_ADAPTER_OR_STORAGE';

/** Код ошибки конфигурации реестра инстансов (§1.1). */
export const INVALID_INSTANCES = 'INVALID_INSTANCES';

/** Роль инстанса в реестре воркера. */
export const INSTANCE_ROLE_PRIMARY = 'primary';
export const INSTANCE_ROLE_TEST = 'test';
export const INSTANCE_ROLES = new Set([INSTANCE_ROLE_PRIMARY, INSTANCE_ROLE_TEST]);

/**
 * Реестр инстансов без явного задания читается как один основной инстанс NVIDIA (§1.1).
 * Провайдер и политика моделей уточняются в #763; здесь — базовая запись по умолчанию.
 */
export function defaultInstances() {
  return [
    {
      id: 'nvidia-primary',
      name: 'NVIDIA',
      role: INSTANCE_ROLE_PRIMARY,
      provider: 'nvidia',
      modelPolicy: null,
      maxConcurrentTasks: 1,
    },
  ];
}

/**
 * Валидировать реестр инстансов: уникальные id, ровно один основной, допустимые поля.
 * Бросает HttpError(400, ..., INVALID_INSTANCES) при нарушении.
 * @param {unknown} value
 * @returns {Array<{id:string,name:string,role:string,provider:string,modelPolicy:(string[]|null),maxConcurrentTasks:number}>}
 */
export function validateInstances(value) {
  if (!Array.isArray(value))
    throw new HttpError(400, 'OCW_INSTANCES должен быть массивом инстансов', INVALID_INSTANCES);
  const instances = [];
  const ids = new Set();
  let primaryCount = 0;
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw new HttpError(400, 'Каждый инстанс — объект', INVALID_INSTANCES);
    const { id, name, role, provider, modelPolicy, maxConcurrentTasks } = entry;
    if (typeof id !== 'string' || !id) throw new HttpError(400, 'Инстансу нужен непустой id', INVALID_INSTANCES);
    if (ids.has(id)) throw new HttpError(400, `Дублирующийся id инстанса: ${id}`, INVALID_INSTANCES);
    ids.add(id);
    if (typeof name !== 'string' || !name)
      throw new HttpError(400, `Инстанс ${id}: нужно непустое имя`, INVALID_INSTANCES);
    if (!INSTANCE_ROLES.has(role))
      throw new HttpError(400, `Инстанс ${id}: роль должна быть ${[...INSTANCE_ROLES].join(' | ')}`, INVALID_INSTANCES);
    if (typeof provider !== 'string' || !provider)
      throw new HttpError(400, `Инстанс ${id}: нужен непустой провайдер`, INVALID_INSTANCES);
    if (modelPolicy !== null && (!Array.isArray(modelPolicy) || !modelPolicy.every((m) => typeof m === 'string' && m)))
      throw new HttpError(400, `Инстанс ${id}: modelPolicy — массив строк или null`, INVALID_INSTANCES);
    if (!Number.isInteger(maxConcurrentTasks) || maxConcurrentTasks < 1)
      throw new HttpError(400, `Инстанс ${id}: maxConcurrentTasks — целое >= 1`, INVALID_INSTANCES);
    if (role === INSTANCE_ROLE_PRIMARY) primaryCount++;
    instances.push({ id, name, role, provider, modelPolicy: modelPolicy ?? null, maxConcurrentTasks });
  }
  if (primaryCount !== 1)
    throw new HttpError(
      400,
      `Должен быть ровно один основной инстанс (role=primary), найдено: ${primaryCount}`,
      INVALID_INSTANCES,
    );
  return instances;
}

/** Прочитать реестр инстансов из переменной окружения OCW_INSTANCES (JSON). Без реестра — один основной NVIDIA. */
function loadInstances(env) {
  const raw = env.OCW_INSTANCES;
  if (!raw) return defaultInstances();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'OCW_INSTANCES — некорректный JSON', INVALID_INSTANCES);
  }
  return validateInstances(parsed);
}

/**
 * Проверить сочетание adapter/storage и наличие требуемых credentials.
 * Бросает HttpError(400, ..., INVALID_ADAPTER_OR_STORAGE) при недопустимом сочетании,
 * и явную ошибку конфигурации при отсутствии credentials.
 * Вызывается при инициализации сервера (server.mjs) и CLI (cli.mjs) — не скрытый фоллбэк.
 * @param {{ tasksAdapter?: string, tasksStorage?: string, tasksSupabaseUrl?: string, tasksSupabaseServiceRoleKey?: string }} config
 */
export function validateAdapterStorage(config) {
  const { tasksAdapter = 'builtin', tasksStorage = 'sqlite' } = config;
  if (!TASK_ADAPTERS.has(tasksAdapter)) {
    throw new HttpError(
      400,
      `Недопустимый OCW_TASKS_ADAPTER="${tasksAdapter}" (ожидается builtin|tfc|compatible)`,
      INVALID_ADAPTER_OR_STORAGE,
    );
  }
  if (tasksAdapter === TASK_ADAPTER_BUILTIN) {
    if (!TASK_STORAGE.has(tasksStorage)) {
      throw new HttpError(
        400,
        `Недопустимый OCW_TASKS_STORAGE="${tasksStorage}" для adapter=builtin (ожидается sqlite|supabase)`,
        INVALID_ADAPTER_OR_STORAGE,
      );
    }
    if (tasksStorage === TASK_STORAGE_SUPABASE) {
      if (!config.tasksSupabaseUrl || !config.tasksSupabaseServiceRoleKey) {
        throw new Error(
          'OCW_TASKS_STORAGE=supabase требует OCW_TASKS_SUPABASE_URL и OCW_TASKS_SUPABASE_SERVICE_ROLE_KEY',
        );
      }
    }
  } else {
    // Для tfc и compatible storage не применим; встроенное хранилище не используется.
    // credentials Supabase не требуются.
  }
  return { tasksAdapter, tasksStorage };
}

export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.OCW_DATA_DIR ?? env.DATA_DIR ?? './data');
  const port = Number(env.OCW_PORT ?? env.PORT ?? 8791);
  const host = env.OCW_HOST ?? env.HOST ?? '127.0.0.1';
  const maxBlobSize = Number(env.OCW_MAX_BLOB_SIZE ?? 32 * 1024 ** 2);
  const maxTotalBytes = Number(env.OCW_MAX_TOTAL_BYTES ?? 2 * 1024 ** 3);
  const minFreeBytes = Number(env.OCW_MIN_FREE_BYTES ?? 1024 ** 3);

  /** TaskService v1 adapter: builtin | tfc | compatible. Выбирается при развёртывании. */
  const tasksAdapter = (env.OCW_TASKS_ADAPTER ?? 'builtin').toLowerCase();
  /** TaskService v1 storage: sqlite | supabase. Только для adapter=builtin. Выбирается при развёртывании. */
  const tasksStorage = env.OCW_TASKS_STORAGE ?? 'sqlite';
  /** TaskService v1 builtin/sqlite — файл хранилища задач (по умолчанию <dataDir>/dev.db). */
  const tasksDbFile = env.OCW_TASKS_DB_FILE ?? path.join(dataDir, 'dev.db');
  /** Busy timeout для busy retry при SQLITE_BUSY (мс). */
  const tasksBusyTimeoutMs = Number(env.OCW_TASKS_BUSY_TIMEOUT_MS ?? 5000);
  /** Хранение записей задач (дни) — для очистки/архива (пока без автоматической очистки). */
  const tasksRetentionDays = Number(env.OCW_TASKS_RETENTION_DAYS ?? 14);
  /** Директория резервных копий файла задач. */
  const tasksBackupDir = env.OCW_TASKS_BACKUP_DIR ?? path.join(dataDir, 'task-backup');

  /** TaskService v1 builtin/supabase — URL Supabase project. */
  const tasksSupabaseUrl = env.OCW_TASKS_SUPABASE_URL ?? '';
  /** service-role ключ Supabase — только на сервере, не в браузер/раннер/логи. */
  const tasksSupabaseServiceRoleKey = env.OCW_TASKS_SUPABASE_SERVICE_ROLE_KEY ?? '';

  // Важно: файл dev.db (SQLite) должен лежать на локальном диске (постоянный volume),
  // не на общей сетевой FS. node:sqlite не поддерживает multiwriter (одновременную запись
  // нескольких процессов в один файл), поэтому единственный писатель — OCW сервер на этом
  // DATA_DIR. Бэкап/восстановление — через `task backup`/`task restore` CLI (сервер остановлен).

  /** Откуда пускать на OCW API (CORS). По умолчанию сайт + localhost на любом порту. */
  const origins = (env.OCW_ORIGINS ?? 'https://tfc-plans-fd2c.web.app,https://tfc-plans-fd2c.firebaseapp.com')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  /** Реестр инстансов воркера: id, имя, роль, провайдер, политика моделей, лимит задач. */
  const instances = loadInstances(env);

  /** Источник задач только для адаптера tfc. */
  const packBase = env.OCW_PACK_BASE ?? 'http://127.0.0.1:8788';
  /** Ключ адаптера tfc. */
  const packToken = env.OCW_PACK_TOKEN ?? '';

  /** gRPC WorkerControl — приватный канал к независимому воркеру (mTLS, HTTP/2). */
  const workerGrpcHost = env.WORKER_GRPC_HOST ?? '127.0.0.1';
  const workerGrpcPort = Number(env.WORKER_GRPC_PORT ?? 8792);
  const workerGrpcCa = env.WORKER_GRPC_CA ?? '';
  const workerGrpcKey = env.WORKER_GRPC_KEY ?? '';
  const workerGrpcCert = env.WORKER_GRPC_CERT ?? '';
  const workerGrpcTimeoutMs = Number(env.WORKER_GRPC_TIMEOUT_MS ?? 10000);

  /** WebSocket (WSS) поток событий от воркера. */
  const wsHost = env.OCW_WS_HOST ?? env.HOST ?? '127.0.0.1';
  const wsPort = Number(env.OCW_WS_PORT ?? 8794);
  const wsWorkerKey = env.OCW_WS_WORKER_KEY ?? '';
  const wsCert = env.OCW_WS_CERT ?? ''; // путь к сертификату WSS (самоподписанный для тестов)
  const wsKey = env.OCW_WS_KEY ?? ''; // путь к приватному ключу WSS
  const wsMaxEventsPerConnection = Number(env.OCW_WS_MAX_EVENTS ?? 10000);
  const wsHeartbeatMs = Number(env.OCW_WS_HEARTBEAT_MS ?? 30000);
  const wsHeartbeatTimeoutMs = Number(env.OCW_WS_HEARTBEAT_TIMEOUT_MS ?? 90000);
  const wsMaxMessageSize = Number(env.OCW_WS_MAX_MESSAGE_SIZE ?? 8 * 1024 * 1024);

  return {
    workerId: env.OCW_WORKER_ID ?? 'main',
    firebaseProject: env.OCW_FIREBASE_PROJECT_ID,
    appCheckProject: env.OCW_APP_CHECK_PROJECT_NUMBER,
    port,
    host,
    dataDir,
    maxBlobSize,
    maxTotalBytes,
    minFreeBytes,
    tasksAdapter,
    tasksStorage,
    tasksDbFile,
    tasksBusyTimeoutMs,
    tasksRetentionDays,
    tasksBackupDir,
    tasksSupabaseUrl,
    tasksSupabaseServiceRoleKey,
    origins,
    packBase,
    packToken,
    ws: {
      host: wsHost,
      port: wsPort,
      workerKey: wsWorkerKey,
      cert: wsCert,
      key: wsKey,
      maxEventsPerConnection: wsMaxEventsPerConnection,
      heartbeatMs: wsHeartbeatMs,
      heartbeatTimeoutMs: wsHeartbeatTimeoutMs,
      maxMessageSize: wsMaxMessageSize,
    },
    workerGrpc: {
      host: workerGrpcHost,
      port: workerGrpcPort,
      ca: workerGrpcCa,
      key: workerGrpcKey,
      cert: workerGrpcCert,
      timeoutMs: workerGrpcTimeoutMs,
    },
    roles: ROLES,
    instances,
    isRole(r) {
      return ROLES.includes(r);
    },

    // ---------------------------------------------------------------- аналитика (OpenCode Worker → Supabase)
    // Аналитика не блокирует нативный task flow: отсутствие credentials → отключена или bounded outbox.
    analyticsEnabled: Boolean(env.OCW_ANALYTICS_ENABLED === '1' || env.OCW_ANALYTICS_ENABLED === 'true'),
    analyticsSupabaseUrl: env.OCW_ANALYTICS_SUPABASE_URL ?? '',
    analyticsSupabaseServiceRoleKey: env.OCW_ANALYTICS_SUPABASE_SERVICE_ROLE_KEY ?? '',
    analyticsOutboxDir: env.OCW_ANALYTICS_OUTBOX_DIR ?? path.join(dataDir, 'analytics-outbox'),
    analyticsOutboxMaxSize: (() => {
      const v = Number(env.OCW_ANALYTICS_OUTBOX_MAX_SIZE ?? 1000);
      return Number.isInteger(v) && v > 0 ? v : 1000;
    })(),
    analyticsRetryMax: (() => {
      const v = Number(env.OCW_ANALYTICS_RETRY_MAX ?? 5);
      return Number.isInteger(v) && v > 0 ? v : 5;
    })(),
    analyticsRetryBackoffMs: (() => {
      const v = Number(env.OCW_ANALYTICS_RETRY_BACKOFF_MS ?? 1000);
      return Number.isInteger(v) && v > 0 ? v : 1000;
    })(),
    analyticsHasCredentials: Boolean(env.OCW_ANALYTICS_SUPABASE_URL && env.OCW_ANALYTICS_SUPABASE_SERVICE_ROLE_KEY),
    /** Хранение сырых событий аналитики (дни), по умолчанию 30. */
    analyticsRawRetentionDays: (() => {
      const v = Number(env.OCW_ANALYTICS_RAW_RETENTION_DAYS ?? 30);
      return Number.isInteger(v) && v > 0 ? v : 30;
    })(),
    /** Хранение агрегатов аналитики (дни), по умолчанию 365. */
    analyticsAggregateRetentionDays: (() => {
      const v = Number(env.OCW_ANALYTICS_AGGREGATE_RETENTION_DAYS ?? 365);
      return Number.isInteger(v) && v > 0 ? v : 365;
    })(),
  };
}
