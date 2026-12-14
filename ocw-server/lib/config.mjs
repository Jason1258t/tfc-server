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

  /** Откуда пускать на OCW API (CORS). По умолчанию сайт + localhost на любом порту. */
  const origins = (env.OCW_ORIGINS ?? 'https://tfc-plans-fd2c.web.app,https://tfc-plans-fd2c.firebaseapp.com')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  /** pack-server, чьи /dev/* маршруты временно проксируются на OCW сервер (compatibility). */
  const packBase = env.OCW_PACK_BASE ?? 'http://127.0.0.1:8788';
  /** pack-ключ для вызовов compatibility-прокси (без ключа — прокси закрыт). */
  const packToken = env.OCW_PACK_TOKEN ?? '';

  return {
    port,
    host,
    dataDir,
    maxBlobSize,
    maxTotalBytes,
    minFreeBytes,
    origins,
    packBase,
    packToken,
    roles: ROLES,
    isRole(r) {
      return ROLES.includes(r);
    },
  };
}
