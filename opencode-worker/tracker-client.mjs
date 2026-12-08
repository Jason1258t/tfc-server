/**
 * Абстрактный интерфейс dev-трекера для OpenCode Worker.
 *
 * TrackerClient задаёт контракт, которым пользуются worker.mjs, serve.mjs и runner.mjs.
 * Конкретная реализация (например, адаптер над HTTP API tfc-plans) подставляется через
 * сервис locate в serve.mjs. Конструктор принимает { enabled = false } — если трекер не
 * настроен,.enabled = false и все методы возвращают заглушки без сети.
 */
export class TrackerClient {
  constructor({ enabled = false } = {}) {
    this.enabled = Boolean(enabled);
    this.url = null;
    this.siteUrl = null;
  }

  /** Задачи в статусе queued в порядке очереди (queued_at) — то, что воркер забирает */
  async queued() {
    return [];
  }

  /** Поставить задачу в очередь воркера; уже queued — без изменений */
  async queue(devId, note) {
    return null;
  }

  /**
   * Вернуть задачу в общий список: из queued — todo без исполнителя; из doing под этим же воркером —
   * тоже todo.
   */
  async release(devId, note, { unlessQueuedAfter = 0 } = {}) {
    return null;
  }

  /** Запись в журнал задачи без смены статуса */
  async note(devId, text) {
    return null;
  }

  /** Взять задачу в работу: статус doing, исполнитель, ветка */
  async start(devId, branch, note) {
    return null;
  }

  /** Опубликовать живой снимок воркера */
  async publish(snapshot) {
    return null;
  }

  /**
   * SSE-канал сервера (GET /dev/<endpoint>).
   * onEvent(name, data) — каждое событие; сигнал signal прерывает соединение.
   */
  async stream(endpoint, onEvent, signal) {
    return null;
  }

  /**
   * Текст задачи очереди из карточки трекера — тем же видом, что и ручная постановка.
   * Статический метод: не нужна instancia трекера.
   */
  static taskText(task, siteUrl) {
    return `Dev-задача #${task.id} «${task.title}» — dev_get id=${task.id} — ${siteUrl}?task=${task.id}`;
  }
}
