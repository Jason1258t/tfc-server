/**
 * Конфиг OCW сервера — только переменные окружения, без runtime-зависимости от pack server.
 * pack-ключи не используются: у OCW сервера свои ключи (lib/auth.mjs), свои роли (admin/worker/site).
 */
import path from 'node:path';

const ROLES = ['admin', 'worker', 'site'];

export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.OCW_DATA_DIR ?? env.DATA_DIR ?? './data');
  const port = Number(env.OCW_PORT ?? env.PORT ?? 8791);
  const host = env.OCW_HOST ?? env.HOST ?? '127.0.0.1';
  const maxBlobSize = Number(env.OCW_MAX_BLOB_SIZE ?? 32 * 1024 ** 2);
  const maxTotalBytes = Number(env.OCW_MAX_TOTAL_BYTES ?? 2 * 1024 ** 3);
  const minFreeBytes = Number(env.OCW_MIN_FREE_BYTES ?? 1024 ** 3);

  /** TaskService v1 storage: sqlite | supabase. Выбирается при развёртывании. */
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

  /** pack-server, чьи /dev/* маршруты временно проксируются на OCW сервер (compatibility). */
  const packBase = env.OCW_PACK_BASE ?? 'http://127.0.0.1:8788';
  /** pack-ключ для вызовов compatibility-прокси (без ключа — прокси закрыт). */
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
  const wsMaxMessageSize = Number(env.OCW_WS_MAX_MESSAGE_SIZE ?? 256 * 1024);

  return {
    port,
    host,
    dataDir,
    maxBlobSize,
    maxTotalBytes,
    minFreeBytes,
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
    isRole(r) {
      return ROLES.includes(r);
    },
  };
}
