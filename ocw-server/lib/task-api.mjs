#!/usr/bin/env node
/**
 * TaskService v1 — HTTP API встроенного трекера задач (builtin/sqlite).
 * Маршруты: GET/POST /tasks, GET/PATCH /tasks/:id, чек-лист, журнал, docs, artifacts.
 * Возвращает [status, body] или null (маршрут не подходит — сервер идёт дальше).
 * Тело ответа содержит поле apiVersion: 'task-service/v1'; заголовок Task-Service-Version: v1
 * сервер добавляет сам при ответе task API.
 *
 * node:*. Без npm-зависимостей. 'type':'module'. JSDoc на русском.
 */
import { HttpError } from './util.mjs';
import { randomBytes } from 'node:crypto';

const API_VERSION = 'task-service/v1';
const KINDS = new Set(['feature', 'fix', 'refactor', 'docs', 'infra', 'idea']);
const PRIORITY_MIN = 0;
const PRIORITY_MAX = 3;
const JOURNAL_LIMIT_DEFAULT = 50;
const DONE_STATES = new Set(['done', 'finished']);
const WRITE_ROLES = new Set(['admin', 'worker']);
const READ_ROLES = new Set(['admin', 'worker', 'site']);

/** Состояния, из которых можно claim (§3.2). */
const CLAIM_FROM_STATES = new Set(['open', 'queued']);

/** Состояния, из которых можно heartbeat (§3.2). */
const HEARTBEAT_FROM_STATES = new Set(['claimed', 'in-progress']);

/** Состояния, из которых можно finish (§3.2). */
const FINISH_FROM_STATES = new Set(['claimed', 'in-progress']);

/** Состояния, из которых можно release (§3.2). */
const RELEASE_FROM_STATES = new Set(['claimed', 'in-progress']);

/** TTL аренды claim по умолчанию: 10 минут. */
const CLAIM_TTL_DEFAULT_MS = 600000;

/** Окно идемпотентности: 24 часа. */
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/** Текущее время (мс). */
function now() {
  return Date.now();
}

/** ID задачи: 16 байт hex. */
function genId() {
  return randomBytes(16).toString('hex');
}

/** Валидировать приоритет (0–3) или вернуть значение по умолчанию. */
function normalizePriority(v) {
  if (v === undefined || v === null) return 1;
  const n = Number(v);
  if (!Number.isInteger(n) || n < PRIORITY_MIN || n > PRIORITY_MAX)
    throw new HttpError(400, `priority должен быть целым ${PRIORITY_MIN}–${PRIORITY_MAX}`);
  return n;
}

/** Проверить право записи (admin/worker). */
function requireWrite(who) {
  if (!who) throw new HttpError(401, 'Нужен ключ OCW: Authorization: Bearer <ключ>');
  if (!WRITE_ROLES.has(who.role))
    throw new HttpError(403, 'Нужен ключ администратора или исполнителя OCW (admin/worker)');
  return who;
}

/** Проверить право чтения (любая роль ключа). */
function requireRead(who) {
  if (!who) throw new HttpError(401, 'Нужен ключ OCW: Authorization: Bearer <ключ>');
  if (!READ_ROLES.has(who.role)) throw new HttpError(403, 'Нужен ключ OCW любой роли (admin/worker/site)');
  return who;
}

/** Сборка объекта задачи для ответа (с apiVersion). */
function taskView(task) {
  return { ...task, apiVersion: API_VERSION };
}

/**
 * Создать TaskService v1 API.
 * @param {object} taskStore — результат openTaskStore(...)
 * @param {object} _config — загруженный конфиг OCW сервера (зарезервировано)
 * @returns {{ handle(method, parts, params, body, who): Promise<[number, object]> | null }}
 */
export function createTaskApi({ taskStore, _config }) {
  if (!taskStore) throw new Error('createTaskApi: taskStore обязателен');

  // -------- хелперы с замыканием на taskStore --------

  /** Сбросить истёкшие аренды claim перед операцией (lazy expiration). */
  function expireStaleClaims() {
    try {
      taskStore.expireStaleClaims();
    } catch {
      // хранилище недоступно — ошибку пробросит следующий вызов к taskStore
    }
  }

  /** Получить задачу с проверкой на 404 и сбросом истёкших аренд. */
  function getTaskFresh(id) {
    expireStaleClaims();
    let task;
    try {
      task = taskStore.getTask(id);
    } catch {
      throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
    }
    if (!task) throw new HttpError(404, 'Задача не найдена', 'NOT_FOUND');
    return task;
  }

  /** Проверить, что who — текущий claim-холдер (или админ для finish). */
  function requireClaimHolder(task, claimId, who, allowAdmin) {
    if (task.claimId !== claimId) {
      if (allowAdmin && who.role === 'admin') return;
      throw new HttpError(
        403,
        'INSUFFICIENT_RIGHTS: задача удерживается другим claim-холдером или аренда истекла',
        'INSUFFICIENT_RIGHTS',
      );
    }
  }

  /** Проверить delivery-readiness: все dependsOn в done/finished. */
  function checkDeliveryReadiness(task) {
    const notDone = [];
    for (const depId of task.dependsOn) {
      const dep = taskStore.getTask(depId);
      if (!dep || !DONE_STATES.has(dep.state)) notDone.push(depId);
    }
    if (notDone.length)
      throw new HttpError(
        409,
        `INVALID_STATE_TRANSITION: зависимости не готовы — ${notDone.join(', ')}`,
        'INVALID_STATE_TRANSITION',
      );
  }

  /** Проверить идемпотентность ключа. Возвращает сохранённый результат или null. */
  function idempotencyCheck(idempotencyKey, operation, taskId, bodyParams) {
    if (!idempotencyKey) return null;
    let existing;
    try {
      existing = taskStore.idempotencyGet(idempotencyKey);
    } catch {
      throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
    }
    if (!existing) return null;
    if (existing.task_id !== taskId || existing.operation !== operation) {
      throw new HttpError(409, 'IDEMPOTENCY_REPLAY: тот же ключ с другой операцией или задачей', 'IDEMPOTENCY_REPLAY');
    }
    // Параметры тела должны совпадать (кроме служебных полей)
    const sameParams = JSON.stringify(bodyParams) === JSON.stringify(existing.result?.requestParams ?? {});
    if (!sameParams)
      throw new HttpError(409, 'IDEMPOTENCY_REPLAY: тот же ключ с другими параметрами операции', 'IDEMPOTENCY_REPLAY');
    return existing.result;
  }

  /** Сохранить результат идемпотентности. */
  function idempotencySave(idempotencyKey, operation, taskId, result, requestParams, nowMs) {
    if (!idempotencyKey) return;
    try {
      taskStore.idempotencyPut(idempotencyKey, {
        operation,
        task_id: taskId,
        result: { ...result, requestParams },
        createdAt: nowMs,
        expiresAt: nowMs + IDEMPOTENCY_TTL_MS,
      });
    } catch {
      // не критично
    }
  }

  return {
    /**
     * Обработать запрос task API.
     * @param {string} method — HTTP метод
     * @param {string[]} parts — части пути после '/' (['tasks'] или ['tasks', id, 'checklist'] …)
     * @param {object} params — query-параметры
     * @param {object|null} body — тело запроса (для POST/PATCH)
     * @param {{ id, name, role }|null} who — результат auth.check (имя ключа = author/by)
     * @returns {Promise<[number, object]>|null} [status, body] или null, если маршрут не task API
     */
    async handle(method, parts, params, body, who) {
      if (parts[0] !== 'tasks') return null;

      // ----------------------- GET /tasks — список -----------------------
      if (method === 'GET' && parts.length === 1) {
        requireRead(who);
        const state = params.state;
        const project = params.project;
        const executor = params.executor;
        const kind = params.kind;
        const area = params.area;
        const priority = params.priority !== undefined ? Number(params.priority) : undefined;
        const queued = params.queued === 'true' || params.queued === '1';
        const sort = params.sort || 'updatedAt';
        const limit = params.limit !== undefined ? Number(params.limit) : undefined;
        const offset = params.offset !== undefined ? Number(params.offset) : undefined;

        let tasks;
        try {
          tasks = taskStore.listTasks({
            state,
            project,
            executor,
            sort: sort === 'queue' ? 'queued_at' : sort,
            limit,
            offset,
          });
        } catch {
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }

        if (queued) tasks = tasks.filter((t) => t.state === 'queued');
        if (kind !== undefined) tasks = tasks.filter((t) => t.kind === kind);
        if (area !== undefined) tasks = tasks.filter((t) => t.area === area);
        if (priority !== undefined) tasks = tasks.filter((t) => t.priority === priority);

        return [200, { tasks: tasks.map(taskView), count: tasks.length, apiVersion: API_VERSION }];
      }

      // ----------------------- POST /tasks — создать -----------------------
      if (method === 'POST' && parts.length === 1) {
        const w = requireWrite(who);
        if (!body || typeof body !== 'object') throw new HttpError(400, 'Тело запроса — не JSON');

        const { title, idempotencyKey } = body;
        if (!title || typeof title !== 'string') throw new HttpError(400, 'Нужен title задачи');

        const kind = body.kind !== undefined ? String(body.kind) : 'feature';
        if (!KINDS.has(kind)) throw new HttpError(400, `kind — ${[...KINDS].join(' или ')}`);
        const priority = normalizePriority(body.priority);
        const nowMs = now();
        const state = body.state !== undefined ? String(body.state) : 'open';
        let queuedAt;
        if (state === 'queued' && body.queuedAt === undefined) queuedAt = nowMs;

        // Идемпотентность: ключ уже был — вернуть существующую задачу (или 409 при других параметрах).
        if (idempotencyKey) {
          let existing;
          try {
            existing = taskStore.idempotencyGet(idempotencyKey);
          } catch {
            throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
          }
          if (existing) {
            const sameParams =
              existing.task_id &&
              (function () {
                const t = taskStore.getTask(existing.task_id);
                return !!t && t.title === title && t.author === w.name;
              })();
            if (!sameParams)
              throw new HttpError(
                409,
                'IDEMPOTENCY_REPLAY: тот же ключ с другими параметрами задачи',
                'IDEMPOTENCY_REPLAY',
              );
            const task = taskStore.getTask(existing.task_id);
            return [200, taskView(task)];
          }
        }

        const id = genId();
        let created;
        try {
          created = taskStore.tx(() => {
            const t = taskStore.insertTask({
              id,
              title,
              body: String(body.body ?? ''),
              kind,
              area: body.area ?? null,
              priority,
              project: body.project ?? null,
              executor: body.executor ?? null,
              state,
              queuedAt,
              rev: 1,
              author: w.name,
              dependsOn: Array.isArray(body.dependsOn) ? body.dependsOn : [],
              checklist: Array.isArray(body.checklist) ? body.checklist : [],
              docs: Array.isArray(body.docs) ? body.docs : [],
              artifacts: Array.isArray(body.artifacts) ? body.artifacts : [],
            });
            taskStore.insertNote(id, {
              kind: 'system',
              author: w.name,
              text: `создана задача «${title}» (idempotencyKey=${idempotencyKey ?? '-'})`,
            });
            return t;
          });
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }

        if (idempotencyKey) {
          try {
            taskStore.idempotencyPut(idempotencyKey, {
              operation: 'create',
              task_id: id,
              result: { id, rev: created.rev },
              createdAt: nowMs,
              expiresAt: nowMs + 24 * 60 * 60 * 1000,
            });
          } catch {
            // не критично: идемпотентность уже проверена выше
          }
        }

        return [201, taskView(created)];
      }

      // ----------------------- 부분 пути: tasks/:id -----------------------
      if (parts.length < 2 || parts[1] === '') return null;
      const id = parts[1];
      const sub = parts[2];

      // ----------------------- GET /tasks/:id — прочитать -----------------------
      if (method === 'GET' && parts.length === 2) {
        requireRead(who);
        let task;
        try {
          task = taskStore.getTask(id);
        } catch {
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }
        if (!task) throw new HttpError(404, 'Задача не найдена', 'NOT_FOUND');

        const notes = taskStore.listNotes(id);
        return [
          200,
          {
            ...taskView(task),
            notes: notes.map((n) => ({ ...n, apiVersion: API_VERSION })),
            notesCount: notes.length,
            apiVersion: API_VERSION,
          },
        ];
      }

      // ----------------------- GET /tasks/:id/revision -----------------------
      if (method === 'GET' && parts.length === 3 && sub === 'revision') {
        requireRead(who);
        let task;
        try {
          task = taskStore.getTask(id);
        } catch {
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }
        if (!task) throw new HttpError(404, 'Задача не найдена', 'NOT_FOUND');
        return [200, { id: task.id, rev: task.rev, updatedAt: task.updatedAt, apiVersion: API_VERSION }];
      }

      // ----------------------- PATCH /tasks/:id — обновить -----------------------
      if (method === 'PATCH' && parts.length === 2) {
        const w = requireWrite(who);
        if (!body || typeof body !== 'object') throw new HttpError(400, 'Тело запроса — не JSON');

        const expectedRev = body.expectedRev !== undefined ? Number(body.expectedRev) : Number(params.expectedRev);
        if (expectedRev === undefined || !Number.isFinite(expectedRev))
          throw new HttpError(400, 'Нужен expectedRev (тело или заголовок Expected-Revision)');

        const changes = {};
        if (body.title !== undefined) changes.title = String(body.title);
        if (body.body !== undefined) changes.body = String(body.body);
        if (body.kind !== undefined) {
          changes.kind = String(body.kind);
          if (!KINDS.has(changes.kind)) throw new HttpError(400, `kind — ${[...KINDS].join(' или ')}`);
        }
        if (body.area !== undefined) changes.area = String(body.area);
        if (body.priority !== undefined) changes.priority = normalizePriority(body.priority);
        if (body.project !== undefined) changes.project = String(body.project);
        if (body.executor !== undefined) changes.executor = String(body.executor);
        if (body.state !== undefined) changes.state = String(body.state);
        if (body.doneAt !== undefined) changes.doneAt = body.doneAt ? Date.now() : null;
        if (body.dependsOn !== undefined) changes.dependsOn = Array.isArray(body.dependsOn) ? body.dependsOn : [];
        if (body.checklist !== undefined) changes.checklist = Array.isArray(body.checklist) ? body.checklist : [];
        if (body.docs !== undefined) changes.docs = Array.isArray(body.docs) ? body.docs : [];
        if (body.artifacts !== undefined) changes.artifacts = Array.isArray(body.artifacts) ? body.artifacts : [];

        let current;
        try {
          current = taskStore.getTask(id);
        } catch {
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }
        if (!current) throw new HttpError(404, 'Задача не найдена', 'NOT_FOUND');

        // Перевод в queued — проверка зависимостей (все dependsOn в done/finished).
        if (changes.state === 'queued' && current.state !== 'queued') {
          const deps = Array.isArray(changes.dependsOn) ? changes.dependsOn : current.dependsOn;
          if (deps.length) {
            const notDone = [];
            for (const depId of deps) {
              const dep = taskStore.getTask(depId);
              if (!dep || !DONE_STATES.has(dep.state)) notDone.push(depId);
            }
            if (notDone.length)
              throw new HttpError(
                409,
                `INVALID_STATE_TRANSITION: зависимости не готовы — ${notDone.join(', ')}`,
                'INVALID_STATE_TRANSITION',
              );
          }
          if (current.queued_at == null) changes.queuedAt = now();
        }

        let updated;
        try {
          updated = taskStore.tx(() => {
            const u = taskStore.updateTask(id, changes, expectedRev, now());
            if (changes.state !== undefined && changes.state !== current.state) {
              taskStore.insertNote(id, {
                kind: 'status',
                author: w.name,
                text: `состояние задачи: ${current.state} → ${changes.state}`,
              });
            }
            return u;
          });
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }

        return [200, taskView(updated)];
      }

      // ----------------------- чек-лист -----------------------
      if (method === 'GET' && parts.length === 3 && sub === 'checklist') {
        requireRead(who);
        let task;
        try {
          task = taskStore.getTask(id);
        } catch {
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }
        if (!task) throw new HttpError(404, 'Задача не найдена', 'NOT_FOUND');
        return [200, { id, checklist: task.checklist, apiVersion: API_VERSION }];
      }

      if (method === 'POST' && parts.length === 3 && sub === 'checklist') {
        const w = requireWrite(who);
        if (!body || typeof body !== 'object') throw new HttpError(400, 'Тело запроса — не JSON');

        let task;
        try {
          task = taskStore.getTask(id);
        } catch {
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }
        if (!task) throw new HttpError(404, 'Задача не найдена', 'NOT_FOUND');

        const checklist = [...task.checklist];
        const text = [];

        if (body.add) {
          const item = { text: String(body.add.text), done: !!body.add.done, order: body.add.order };
          if (!item.text) throw new HttpError(400, 'Нужен text пункта чек-листа');
          item.order = item.order !== undefined ? Number(item.order) : checklist.length;
          checklist.push(item);
          text.push(`чек-лист: добавлен пункт «${item.text}»`);
        } else if (body.done !== undefined) {
          const num = Number(body.done);
          if (!Number.isInteger(num) || num < 1 || num > checklist.length)
            throw new HttpError(400, 'Неверный номер пункта чек-листа (done)');
          checklist[num - 1].done = true;
          text.push(`чек-лист: пункт №${num} отмечен выполненным`);
        } else if (body.undone !== undefined) {
          const num = Number(body.undone);
          if (!Number.isInteger(num) || num < 1 || num > checklist.length)
            throw new HttpError(400, 'Неверный номер пункта чек-листа (undone)');
          checklist[num - 1].done = false;
          text.push(`чек-лист: пункт №${num} возвращён в невыполненные`);
        } else if (body.edit) {
          const num = Number(body.edit.num);
          if (!Number.isInteger(num) || num < 1 || num > checklist.length)
            throw new HttpError(400, 'Неверный номер пункта чек-листа (edit)');
          if (!body.edit.text) throw new HttpError(400, 'Нужен text пункта чек-листа (edit)');
          checklist[num - 1].text = String(body.edit.text);
          text.push(`чек-лист: пункт №${num} изменён`);
        } else if (body.remove !== undefined) {
          const num = Number(body.remove);
          if (!Number.isInteger(num) || num < 1 || num > checklist.length)
            throw new HttpError(400, 'Неверный номер пункта чек-листа (remove)');
          const removed = checklist.splice(num - 1, 1)[0];
          text.push(`чек-лист: пункт №${num} удалён («${removed.text}»)`);
        } else if (body.move) {
          const num = Number(body.move.num);
          const after = Number(body.move.after);
          if (!Number.isInteger(num) || num < 1 || num > checklist.length)
            throw new HttpError(400, 'Неверный номер пункта чек-листа (move)');
          if (!Number.isInteger(after) || after < 0 || after > checklist.length)
            throw new HttpError(400, 'Неверная позиция после (move.after)');
          const item = checklist.splice(num - 1, 1)[0];
          const insertAt = after >= num ? after - 1 : after;
          checklist.splice(insertAt, 0, item);
          text.push(`чек-лист: пункт №${num} перемещён после позиции ${after}`);
        } else {
          throw new HttpError(400, 'Укажите add / done / undone / edit / remove / move');
        }

        let updated;
        try {
          updated = taskStore.tx(() => {
            const u = taskStore.updateTask(id, { checklist }, task.rev, now());
            taskStore.insertNote(id, { kind: 'system', author: w.name, text: text.join('; ') });
            return u;
          });
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }

        return [200, { ...taskView(updated), checklist: updated.checklist, apiVersion: API_VERSION }];
      }

      // ----------------------- журнал -----------------------
      if (method === 'GET' && parts.length === 3 && sub === 'journal') {
        requireRead(who);
        let task;
        try {
          task = taskStore.getTask(id);
        } catch {
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }
        if (!task) throw new HttpError(404, 'Задача не найдена', 'NOT_FOUND');

        const limit = params.limit !== undefined ? Number(params.limit) : JOURNAL_LIMIT_DEFAULT;
        const offset = params.offset !== undefined ? Number(params.offset) : 0;
        const notes = taskStore.listNotes(id).slice().reverse();
        const page = notes.slice(offset, offset + limit);
        return [
          200,
          {
            id,
            journal: page.map((n) => ({ ...n, apiVersion: API_VERSION })),
            count: notes.length,
            limit,
            offset,
            apiVersion: API_VERSION,
          },
        ];
      }

      if (method === 'POST' && parts.length === 3 && sub === 'journal') {
        const w = requireWrite(who);
        if (!body || typeof body !== 'object') throw new HttpError(400, 'Тело запроса — не JSON');
        const { kind, text, author } = body;
        if (!text || typeof text !== 'string') throw new HttpError(400, 'Нужен text заметки');
        if (kind !== undefined && !['comment', 'note', 'status', 'system'].includes(kind))
          throw new HttpError(400, 'kind — comment, note, status или system');

        let task;
        try {
          task = taskStore.getTask(id);
        } catch {
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }
        if (!task) throw new HttpError(404, 'Задача не найдена', 'NOT_FOUND');

        let note;
        try {
          note = taskStore.tx(() => {
            const n = taskStore.insertNote(id, {
              kind: kind ?? 'note',
              author: author ?? w.name,
              text,
            });
            return n;
          });
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(503, 'Хранилище задачи недоступен', 'SOURCE_UNAVAILABLE');
        }

        return [201, { ...note, apiVersion: API_VERSION }];
      }

      // ----------------------- docs -----------------------
      if (method === 'GET' && parts.length === 3 && sub === 'docs') {
        requireRead(who);
        let task;
        try {
          task = taskStore.getTask(id);
        } catch {
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }
        if (!task) throw new HttpError(404, 'Задача не найдена', 'NOT_FOUND');
        return [200, { id, docs: task.docs, apiVersion: API_VERSION }];
      }

      if (method === 'POST' && parts.length === 3 && sub === 'docs') {
        const w = requireWrite(who);
        if (!body || typeof body !== 'object') throw new HttpError(400, 'Тело запроса — не JSON');
        const { title, type, url } = body;
        if (!title || !url) throw new HttpError(400, 'Нужен title и url документа');

        let task;
        try {
          task = taskStore.getTask(id);
        } catch {
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }
        if (!task) throw new HttpError(404, 'Задача не найдена', 'NOT_FOUND');

        const docs = [...task.docs, { title, type: type ?? 'plan', url, author: w.name, createdAt: now() }];
        let updated;
        try {
          updated = taskStore.tx(() => {
            const u = taskStore.updateTask(id, { docs }, task.rev, now());
            taskStore.insertNote(id, {
              kind: 'system',
              author: w.name,
              text: `документ добавлен: ${title} (${url})`,
            });
            return u;
          });
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }
        return [201, { ...taskView(updated), docs: updated.docs, apiVersion: API_VERSION }];
      }

      // ----------------------- artifacts -----------------------
      if (method === 'GET' && parts.length === 3 && sub === 'artifacts') {
        requireRead(who);
        let task;
        try {
          task = taskStore.getTask(id);
        } catch {
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }
        if (!task) throw new HttpError(404, 'Задача не найдена', 'NOT_FOUND');
        return [200, { id, artifacts: task.artifacts, apiVersion: API_VERSION }];
      }

      if (method === 'POST' && parts.length === 3 && sub === 'artifacts') {
        const w = requireWrite(who);
        if (!body || typeof body !== 'object') throw new HttpError(400, 'Тело запроса — не JSON');
        const { file_id, name, mime, sha256, size } = body;
        if (!file_id || !name) throw new HttpError(400, 'Нужен file_id и name артефакта');

        let task;
        try {
          task = taskStore.getTask(id);
        } catch {
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }
        if (!task) throw new HttpError(404, 'Задача не найдена', 'NOT_FOUND');

        const artifacts = [
          ...task.artifacts,
          {
            file_id,
            name,
            mime: mime ?? null,
            sha256: sha256 ?? null,
            size: size ?? null,
            uploadedAt: now(),
            author: w.name,
          },
        ];
        let updated;
        try {
          updated = taskStore.tx(() => {
            const u = taskStore.updateTask(id, { artifacts }, task.rev, now());
            taskStore.insertNote(id, {
              kind: 'system',
              author: w.name,
              text: `артефакт добавлен: ${name} (${file_id})`,
            });
            return u;
          });
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }
        return [201, { ...taskView(updated), artifacts: updated.artifacts, apiVersion: API_VERSION }];
      }

      // ----------------------- POST /tasks/:id/claim -----------------------
      if (method === 'POST' && parts.length === 3 && sub === 'claim') {
        const w = requireWrite(who);
        if (!body || typeof body !== 'object') throw new HttpError(400, 'Тело запроса — не JSON');

        const { claimId, claimTtl, idempotencyKey, executor } = body;
        const nowMs = now();
        const task = getTaskFresh(id);

        // Идемпотентность — проверяем до валидации состояния, чтобы повторить кэшированный результат.
        const cached = idempotencyCheck(idempotencyKey, 'claim', id, { claimId, claimTtl, executor });
        if (cached) return [200, taskView(cached)];

        if (!CLAIM_FROM_STATES.has(task.state)) {
          // Задача уже удерживается другим claim — 403 INSUFFICIENT_RIGHTS.
          // Финальные состояния (finished/dropped) — 409 INVALID_STATE_TRANSITION.
          if (task.state === 'claimed' || task.state === 'in-progress')
            throw new HttpError(
              403,
              'INSUFFICIENT_RIGHTS: задача удерживается другим claim-холдером',
              'INSUFFICIENT_RIGHTS',
            );
          throw new HttpError(
            409,
            `INVALID_STATE_TRANSITION: claim из состояния ${task.state} недопустим`,
            'INVALID_STATE_TRANSITION',
          );
        }

        // Если у задачи задан executor, только он может claim.
        if (task.executor && task.executor !== w.name)
          throw new HttpError(403, 'INSUFFICIENT_RIGHTS: задача адресована другому исполнителю', 'INSUFFICIENT_RIGHTS');

        // Идемпотентность (проверена выше перед валидацией состояния)

        const newClaimId = claimId || genId();
        const ttlMs = claimTtl !== undefined ? Number(claimTtl) : CLAIM_TTL_DEFAULT_MS;
        if (!Number.isInteger(ttlMs) || ttlMs <= 0)
          throw new HttpError(400, 'claimTtl должен быть положительным целым числом мс');

        let updated;
        try {
          updated = taskStore.tx(() => {
            const u = taskStore.claim(
              id,
              {
                claimId: newClaimId,
                claimHolder: w.name,
                claimTtl: ttlMs,
                claimExpiresAt: nowMs + ttlMs,
                state: 'claimed',
                executor: executor ?? task.executor,
                queuedAt: task.state === 'queued' ? task.queuedAt : null,
              },
              nowMs,
            );
            taskStore.insertNote(id, {
              kind: 'system',
              author: w.name,
              text: `claim задачи: ${w.name} взял в работу (claimId=${newClaimId}, ttl=${ttlMs}мс)`,
            });
            return u;
          });
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }

        idempotencySave(
          idempotencyKey,
          'claim',
          id,
          updated,
          { claimId: newClaimId, claimTtl: ttlMs, executor },
          nowMs,
        );
        return [201, taskView(updated)];
      }

      // ----------------------- POST /tasks/:id/heartbeat -----------------------
      if (method === 'POST' && parts.length === 3 && sub === 'heartbeat') {
        const w = requireWrite(who);
        if (!body || typeof body !== 'object') throw new HttpError(400, 'Тело запроса — не JSON');

        const { claimId, claimTtl, idempotencyKey } = body;
        if (!claimId) throw new HttpError(400, 'Нужен claimId');
        const nowMs = now();
        const task = getTaskFresh(id);

        // Идемпотентность — проверяем до валидации состояния.
        const cached = idempotencyCheck(idempotencyKey, 'heartbeat', id, { claimId, claimTtl });
        if (cached) return [200, taskView(cached)];

        if (!HEARTBEAT_FROM_STATES.has(task.state))
          throw new HttpError(
            409,
            `INVALID_STATE_TRANSITION: heartbeat из состояния ${task.state} недопустим`,
            'INVALID_STATE_TRANSITION',
          );

        requireClaimHolder(task, claimId, w, false);

        // Идемпотентность (проверена выше перед валидацией состояния)

        const ttlMs = claimTtl !== undefined ? Number(claimTtl) : (task.claimTtl ?? CLAIM_TTL_DEFAULT_MS);
        if (!Number.isInteger(ttlMs) || ttlMs <= 0)
          throw new HttpError(400, 'claimTtl должен быть положительным целым числом мс');

        let updated;
        try {
          updated = taskStore.tx(() => {
            const u = taskStore.updateTask(
              id,
              {
                state: 'in-progress',
                claimId,
                claimHolder: w.name,
                claimTtl: ttlMs,
                claimExpiresAt: nowMs + ttlMs,
              },
              task.rev,
              nowMs,
            );
            taskStore.insertNote(id, {
              kind: 'system',
              author: w.name,
              text: `heartbeat задачи: аренда продлена (claimId=${claimId}, ttl=${ttlMs}мс)`,
            });
            return u;
          });
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }

        idempotencySave(idempotencyKey, 'heartbeat', id, updated, { claimId, claimTtl: ttlMs }, nowMs);
        return [200, taskView(updated)];
      }

      // ----------------------- POST /tasks/:id/finish -----------------------
      if (method === 'POST' && parts.length === 3 && sub === 'finish') {
        const w = requireWrite(who);
        if (!body || typeof body !== 'object') throw new HttpError(400, 'Тело запроса — не JSON');

        const { claimId, result, idempotencyKey } = body;
        const nowMs = now();
        const task = getTaskFresh(id);

        // Идемпотентность — проверяем до валидации состояния.
        const cached = idempotencyCheck(idempotencyKey, 'finish', id, { claimId, result });
        if (cached) return [200, taskView(cached)];

        if (!FINISH_FROM_STATES.has(task.state)) {
          // Аренда истекла, задача возвращена в open — старый claimId больше не валиден.
          if (task.state === 'open' && claimId)
            throw new HttpError(
              403,
              'INSUFFICIENT_RIGHTS: аренда claim истекла, задача возвращена в open',
              'INSUFFICIENT_RIGHTS',
            );
          throw new HttpError(
            409,
            `INVALID_STATE_TRANSITION: finish из состояния ${task.state} недопустим`,
            'INVALID_STATE_TRANSITION',
          );
        }

        // Только claim-холдер или админ может finish.
        if (task.claimId !== claimId && w.role !== 'admin')
          throw new HttpError(
            403,
            'INSUFFICIENT_RIGHTS: только claim-холдер или админ может завершить задачу',
            'INSUFFICIENT_RIGHTS',
          );

        // Delivery-readiness: все dependsOn в done/finished.
        checkDeliveryReadiness(task);

        // Идемпотентность (проверена выше перед валидацией состояния)

        let updated;
        try {
          updated = taskStore.tx(() => {
            const u = taskStore.clearClaimFields(id, 'finished', nowMs, task.rev, {
              doneAt: nowMs,
              result,
            });
            taskStore.insertNote(id, {
              kind: 'system',
              author: w.name,
              text: `finish задачи: завершена (результат: ${result ?? '-'})`,
            });
            return u;
          });
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }

        // Сохраняем результат finish в системной заметке (§3.5).
        try {
          taskStore.insertNote(id, {
            kind: 'system',
            author: w.name,
            text: `результат finish: ${typeof result === 'string' ? result : JSON.stringify(result ?? null)}`,
          });
        } catch {}

        idempotencySave(idempotencyKey, 'finish', id, updated, { claimId, result }, nowMs);
        return [200, taskView(updated)];
      }

      // ----------------------- POST /tasks/:id/release -----------------------
      if (method === 'POST' && parts.length === 3 && sub === 'release') {
        const w = requireWrite(who);
        if (!body || typeof body !== 'object') throw new HttpError(400, 'Тело запроса — не JSON');

        const { claimId, idempotencyKey } = body;
        if (!claimId) throw new HttpError(400, 'Нужен claimId');
        const nowMs = now();
        const task = getTaskFresh(id);

        // Идемпотентность — проверяем до валидации состояния.
        const cached = idempotencyCheck(idempotencyKey, 'release', id, { claimId });
        if (cached) return [200, taskView(cached)];

        if (!RELEASE_FROM_STATES.has(task.state))
          throw new HttpError(
            409,
            `INVALID_STATE_TRANSITION: release из состояния ${task.state} недопустим`,
            'INVALID_STATE_TRANSITION',
          );

        requireClaimHolder(task, claimId, w, false);

        // Идемпотентность (проверена выше перед валидацией состояния)

        let updated;
        try {
          updated = taskStore.tx(() => {
            const u = taskStore.clearClaimFields(id, 'open', nowMs, task.rev);
            taskStore.insertNote(id, {
              kind: 'system',
              author: w.name,
              text: `release задачи: освобождена из claim (claimId=${claimId})`,
            });
            return u;
          });
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(503, 'Хранилище задач недоступен', 'SOURCE_UNAVAILABLE');
        }

        idempotencySave(idempotencyKey, 'release', id, updated, { claimId }, nowMs);
        return [200, taskView(updated)];
      }

      return null;
    },
  };
}
