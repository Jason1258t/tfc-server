import { HttpError } from './util.mjs';
import { isWorkerKey, isExecutorControlAdmin } from './dev-worker.mjs';

const freshMs = 120000;
function blocked(closed) {
  throw new HttpError(409, closed ? 'Прежний канал воркера закрыт' : 'Ожидается свежий снимок воркера', {
    code: closed ? 'OCW_LEGACY_CLOSED' : 'OCW_LEGACY_NOT_READY',
  });
}

// Право публикации при откате получает один ключ. Снимок из БД до старта процесса
// и запись техработ не могут открыть управление, даже если их отметка времени свежая.
export function legacyOcw(env, now = Date.now) {
  const mode = env.PACK_OCW_LEGACY_MODE ?? 'legacy';
  if (mode === 'legacy') return null;
  if (!['closed', 'rollback'].includes(mode)) throw Error('Неизвестный PACK_OCW_LEGACY_MODE');
  const key = env.PACK_OCW_ROLLBACK_KEY_ID;
  if (mode === 'rollback' && !key?.trim()) throw Error('Нужен PACK_OCW_ROLLBACK_KEY_ID');
  const started = now();
  let published = 0;
  function ready() {
    if (mode === 'closed') blocked(true);
    const time = now();
    if (!published || time < published || time - published >= freshMs) blocked(false);
  }
  function publisher(who) {
    if (!isWorkerKey(who) || who.id !== key) throw new HttpError(403, 'Нужен ключ публикации воркера');
  }
  return {
    ready,
    check(method, [name, id, sub], who) {
      if (name === 'worker' && id === 'reconciliation-capability') return;
      const queue = name === 'queue' || (name === 'tasks' && sub === 'requeue');
      if (!queue && !['worker', 'stats', 'session', 'command', 'sse'].includes(name)) return;
      if (mode === 'closed') blocked(true);
      if (name === 'worker' && !id && method === 'PUT') return publisher(who);
      ready();
      if (name === 'worker' && ['stream', 'session'].includes(id)) return publisher(who);
      if (name === 'worker' && method !== 'GET' && !isExecutorControlAdmin(who))
        throw new HttpError(403, 'Нужен администратор для управления воркером');
    },
    publish(body, who, snapshot) {
      if (mode === 'closed') blocked(true);
      publisher(who);
      const time = now();
      if (
        !Number.isSafeInteger(body?.updatedAt) ||
        body.updatedAt < started ||
        body.updatedAt <= published ||
        body.updatedAt > time ||
        time - body.updatedAt >= freshMs ||
        typeof body.paused !== 'boolean' ||
        !Array.isArray(body.waiting) ||
        !Array.isArray(body.history) ||
        !Array.isArray(body.instances) ||
        !body.currentByExecutor ||
        typeof body.currentByExecutor !== 'object' ||
        Array.isArray(body.currentByExecutor) ||
        body.workerEpoch !== undefined ||
        body.statisticsProtocol !== undefined
      )
        blocked(false);
      const saved = snapshot.put(body, who, time);
      published = body.updatedAt;
      return saved;
    },
  };
}
