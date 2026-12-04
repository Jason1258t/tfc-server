/**
 * Клиент dev-трекера на сервере сборки (server/pack-server/lib/dev.mjs). Очередь воркера живёт в трекере:
 * задача в статусе queued («В очереди воркера») ждёт воркер, он сам её забирает (pull — у воркера нет
 * входящего адреса) и сам возвращает статус. Одним клиентом пользуются очередь (worker.mjs, serve.mjs)
 * и запуск попытки (runner.mjs). Задачи в трекере показываются на сайте /dev.
 */
import { retryAfter } from './retry.mjs';
import { networkFailure } from './net.mjs';

export const TRACKER_SITE = 'https://tfc-plans-fd2c.web.app/dev';

/** null — трекер не настроен (нет TFC_PACK_URL/TFC_PACK_TOKEN): очередь работает локально без него */
export function createTrackerClient({ url, token, agentName, siteUrl = TRACKER_SITE }) {
  if (!url || !token) return null;
  async function request(method, endpoint, body) {
    const target = url.replace(/\/$/, '') + '/dev/' + endpoint;
    const started = Date.now();
    let response;
    try {
      response = await fetch(target, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify({ ...body, by: agentName }) : undefined,
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      // Сеть без адреса, статуса и кода причины — «fetch failed» ничего не объясняет
      const failure = networkFailure({
        operation: `tracker ${method}`,
        url: target,
        error: e,
        durationMs: Date.now() - started,
      });
      throw Object.assign(
        new Error(
          `Dev tracker недоступен: ${failure.operation} · ${failure.endpoint} · ${failure.cause.code ?? failure.cause.message}`,
        ),
        {
          network: failure,
        },
      );
    }
    const out = await response.json().catch(() => ({}));
    if (!response.ok)
      throw Object.assign(new Error(`Dev tracker HTTP ${response.status}: ${out.error ?? 'ошибка'}`), {
        retryAfterMs: retryAfter(response.headers.get('retry-after')),
        network: networkFailure({
          operation: `tracker ${method}`,
          url: target,
          status: response.status,
          durationMs: Date.now() - started,
        }),
      });
    return out;
  }
  return {
    url,
    siteUrl,
    request,
    /** Задачи в статусе queued в порядке очереди (queued_at) — то, что воркер забирает */
    async queued() {
      return (await request('GET', 'tasks?status=queued&order=queue')).tasks;
    },
    /** Поставить задачу dev-трекера в очередь воркера; уже queued — без изменений */
    async queue(devId, note) {
      return request('PATCH', `tasks/${devId}`, { status: 'queued', ...(note && { note }) });
    },
    /**
     * Вернуть задачу в общий список: из queued — todo без исполнителя. Если её уже увели из очереди
     * (doing/todo у другого исполнителя) — поля не трогаем, остаётся только запись в журнале.
     */
    async release(devId, note) {
      const { task } = await request('GET', `tasks/${devId}`);
      if (task.status === 'queued') return request('PATCH', `tasks/${devId}`, { status: 'todo', assignee: null, note });
      return request('POST', `tasks/${devId}/notes`, { text: note });
    },
    async note(devId, text) {
      return request('POST', `tasks/${devId}/notes`, { text });
    },
    async start(devId, branch, note) {
      return request('POST', `tasks/${devId}/start`, { branch, note });
    },
    /** Опубликовать живой снимок воркера: сайт читает его с сервера сборки, к воркеру напрямую не ходит */
    publish(snapshot) {
      return request('PUT', 'worker', snapshot);
    },
  };
}

/** Текст задачи очереди из карточки трекера — тем же видом, что и ручная постановка */
export function taskText(task, siteUrl = TRACKER_SITE) {
  return `Dev-задача #${task.id} «${task.title}» — dev_get id=${task.id} — ${siteUrl}?task=${task.id}`;
}
