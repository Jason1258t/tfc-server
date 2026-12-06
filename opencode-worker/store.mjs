import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export const ACTIVE = ['pending', 'blocked', 'running'];
export const TERMINAL = ['completed', 'failed', 'cancelled'];

export function parseTaskText(text) {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 65536)
    throw new Error('Текст задачи должен содержать от 1 до 65536 байт');
  const ids = [...text.matchAll(/(?:dev_get\s+id\s*=\s*|Dev-задача\s*#)(\d+)/giu)].map((m) => Number(m[1]));
  if (!ids.length || ids.some((id) => !Number.isSafeInteger(id) || id < 1) || new Set(ids).size !== 1)
    throw new Error('Нужен однозначный номер: Dev-задача #… или dev_get id=…');
  return ids[0];
}

export class Store {
  constructor(file) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, project TEXT NOT NULL, dev_id INTEGER NOT NULL,
        status TEXT NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL, queue_at INTEGER);
      CREATE UNIQUE INDEX IF NOT EXISTS active_dev ON tasks(project,dev_id)
        WHERE status IN ('pending','blocked','running');
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attempt_results (task_id TEXT NOT NULL, number INTEGER NOT NULL,
        outcome TEXT NOT NULL, reason TEXT, result TEXT NOT NULL, finalized_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, number));`);
    // Порядок очереди — queued_at из трекера; колонка добавляется базам, созданным до синхронизации порядка
    if (
      !this.db
        .prepare('pragma table_info(tasks)')
        .all()
        .some((c) => c.name === 'queue_at')
    )
      this.db.exec('alter table tasks add column queue_at integer');
    this.file = file;
  }
  lock() {
    this.mutex = new DatabaseSync(`${this.file}.lock`);
    this.mutex.exec('PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS mutex (id); BEGIN EXCLUSIVE;');
  }
  close() {
    this.mutex?.close();
    this.db.close();
  }
  get(id) {
    const row = this.db.prepare('SELECT data FROM tasks WHERE id=?').get(id);
    if (!row) throw Object.assign(new Error('Задача очереди не найдена'), { statusCode: 404 });
    return JSON.parse(row.data);
  }
  /**
   * Порядок записей — очередь трекера: queue_at (queued_at задачи в трекере), без него — момент
   * появления записи. Пересортировка на сайте доходит до воркера через setQueueAt.
   */
  list() {
    return this.db
      .prepare('SELECT data FROM tasks ORDER BY COALESCE(queue_at, created), rowid')
      .all()
      .map((r) => JSON.parse(r.data));
  }
  next() {
    return this.list().find((t) => ['pending', 'blocked'].includes(t.status) && (t.notBefore ?? 0) <= Date.now());
  }
  add(project, text, queueAt = null, queueGeneration = null) {
    const devId = parseTaskText(text);
    const task = {
      id: randomUUID(),
      project,
      devId,
      text,
      status: 'pending',
      createdAt: Date.now(),
      attempts: [],
      // Идентификатор постановки в трекере: сверка по нему, а не по queued_at (меняется при пересортировке)
      queueGeneration,
    };
    try {
      this.db
        .prepare('INSERT INTO tasks (id,project,dev_id,status,created,data,queue_at) VALUES (?,?,?,?,?,?,?)')
        .run(task.id, project, devId, task.status, task.createdAt, JSON.stringify(task), queueAt);
    } catch (e) {
      if (e.code?.includes('CONSTRAINT') || e.message.includes('UNIQUE'))
        throw Object.assign(new Error('Эта dev-задача уже находится в очереди'), { statusCode: 409 });
      throw e;
    }
    return task;
  }
  /** Свежий порядок из трекера: ждущим записям задачи ставится её queued_at; уже менялось — записи не трогаем */
  setQueueAt(devId, queueAt) {
    this.db
      .prepare(
        "UPDATE tasks SET queue_at = ? WHERE dev_id = ? AND status IN ('pending','blocked') " + 'AND queue_at IS NOT ?',
      )
      .run(queueAt, devId, queueAt);
  }
  update(id, fields) {
    const task = { ...this.get(id), ...fields, updatedAt: Date.now() };
    this.db.prepare('UPDATE tasks SET status=?,data=? WHERE id=?').run(task.status, JSON.stringify(task), id);
    return task;
  }
  paused() {
    return this.db.prepare("SELECT value FROM settings WHERE key='paused'").get()?.value === 'true';
  }
  pause(value) {
    this.db
      .prepare("INSERT INTO settings VALUES ('paused',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(String(value));
  }
  /**
   * Результат попытки хранится один раз и больше не меняется: первая финализация побеждает.
   * Итог задачи ссылается на попытку, а не хранит чужой результат рядом.
   */
  finalizeAttempt(taskId, number, { outcome, reason = null, result = null }) {
    const finalizedAt = Date.now();
    const payload = JSON.stringify(result ?? { ok: outcome === 'completed', error: reason });
    this.db
      .prepare(
        'INSERT INTO attempt_results (task_id,number,outcome,reason,result,finalized_at) VALUES (?,?,?,?,?,?) ' +
          'ON CONFLICT(task_id,number) DO NOTHING',
      )
      .run(taskId, number, outcome, reason, payload, finalizedAt);
    return this.attemptResult(taskId, number);
  }
  attemptResult(taskId, number) {
    const row = this.db
      .prepare('SELECT outcome,reason,result,finalized_at FROM attempt_results WHERE task_id=? AND number=?')
      .get(taskId, number);
    if (!row) return null;
    let result = null;
    try {
      result = JSON.parse(row.result);
    } catch {
      result = null;
    }
    return {
      outcome: row.outcome,
      reason: row.reason,
      result,
      finalizedAt: row.finalized_at,
    };
  }
  attemptResults(taskId) {
    return this.db
      .prepare('SELECT number,outcome,reason,result,finalized_at FROM attempt_results WHERE task_id=? ORDER BY number')
      .all(taskId)
      .map((row) => {
        let result = null;
        try {
          result = JSON.parse(row.result);
        } catch {
          result = null;
        }
        return {
          number: row.number,
          outcome: row.outcome,
          reason: row.reason,
          result,
          finalizedAt: row.finalized_at,
        };
      });
  }
}
