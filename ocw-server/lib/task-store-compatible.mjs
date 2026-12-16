/**
 * TaskService v1 — фейковый совместимый адаптер (adapter=compatible) для тестов контракта.
 * Реализует интерфейс openTaskStore() identical to task-store.mjs, но данные хранятся в памяти
 * (не persistent). Опциональные能力 (may) возвращают 'unsupported'; обязательные (must)
 * поддерживаются. Если бы must отсутствовал — отказ при инициализации UNSUPPORTED_ADAPTER
 * (реализовано в task-api.getCapabilities через missingMust).
 *
 * Используется только для проверки контракта task-service/v1, не для production.
 * node:*. Без npm-зависимостей. 'type':'module'. JSDoc на русском.
 */
import { HttpError } from './util.mjs';

const _IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

function taskFromRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    title: r.title,
    body: r.body ?? '',
    kind: r.kind ?? 'feature',
    area: r.area ?? null,
    priority: Number(r.priority ?? 1),
    project: r.project ?? null,
    executor: r.executor ?? null,
    state: r.state ?? 'open',
    rev: Number(r.rev ?? 1),
    claimId: r.claimId ?? null,
    claimHolder: r.claimHolder ?? null,
    claimTtl: r.claimTtl ?? null,
    claimExpiresAt: r.claimExpiresAt ?? null,
    queuedAt: r.queuedAt ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    doneAt: r.doneAt ?? null,
    result: r.result ? JSON.parse(r.result) : null,
    author: r.author ?? null,
    dependsOn: JSON.parse(r.dependsOn ?? '[]'),
    checklist: JSON.parse(r.checklist ?? '[]'),
    docs: JSON.parse(r.docs ?? '[]'),
    artifacts: JSON.parse(r.artifacts ?? '[]'),
    workerMayTake: r.workerMayTake !== undefined ? r.workerMayTake === true : true,
  };
}

export function openTaskStoreCompatible(_config = {}) {
  const tasks = new Map();
  const notes = new Map();
  const idempotency = new Map();
  let noteSeq = 0;

  const tx = async (fn) => fn();

  return {
    db: null,
    tx,
    getTask(id) {
      return taskFromRow(tasks.get(id) ?? null);
    },
    listTasks({ state, project, executor, sort = 'updated_at', limit, offset } = {}) {
      let list = Array.from(tasks.values()).map(taskFromRow);
      if (state !== undefined) list = list.filter((t) => t.state === state);
      if (project !== undefined) list = list.filter((t) => t.project === project);
      if (executor !== undefined) list = list.filter((t) => t.executor === executor);
      const orderMap = {
        updated_at: (a, b) => b.updatedAt - a.updatedAt,
        created_at: (a, b) => b.createdAt - a.createdAt,
        queued_at: (a, b) => (a.queuedAt ?? 0) - (b.queuedAt ?? 0),
        priority: (a, b) => b.priority - a.priority || b.updatedAt - a.updatedAt,
      };
      list.sort(orderMap[sort] ?? orderMap.updated_at);
      if (offset !== undefined) list = list.slice(Math.trunc(offset));
      if (limit !== undefined) list = list.slice(0, Math.trunc(limit));
      return list;
    },
    insertTask({
      id,
      title,
      body = '',
      kind = 'feature',
      area,
      priority = 1,
      project,
      executor,
      state = 'open',
      rev = 1,
      claimId,
      claimHolder,
      claimTtl,
      claimExpiresAt,
      queuedAt,
      createdAt,
      updatedAt,
      doneAt,
      result,
      author,
      dependsOn = [],
      checklist = [],
      docs = [],
      artifacts = [],
      workerMayTake = true,
    }) {
      if (!id || !title || !author) throw new HttpError(400, 'Нужен id, title и author задачи');
      const now = createdAt ?? Date.now();
      const row = {
        id,
        title,
        body: String(body),
        kind,
        area,
        priority,
        project,
        executor,
        state,
        rev,
        claimId: claimId ?? null,
        claimHolder: claimHolder ?? null,
        claimTtl: claimTtl ?? null,
        claimExpiresAt: claimExpiresAt ?? null,
        queuedAt: queuedAt ?? null,
        createdAt: now,
        updatedAt: updatedAt ?? now,
        doneAt: doneAt ?? null,
        result: result ? JSON.stringify(result) : null,
        author,
        dependsOn: JSON.stringify(dependsOn),
        checklist: JSON.stringify(checklist),
        docs: JSON.stringify(docs),
        artifacts: JSON.stringify(artifacts),
        workerMayTake: workerMayTake === false ? false : true,
      };
      tasks.set(id, row);
      return taskFromRow(row);
    },
    updateTask(id, changes, expectedRev, nowMs = Date.now()) {
      const current = this.getTask(id);
      if (!current) throw new HttpError(404, 'Задача не найдена');
      if (Number(current.rev) !== Number(expectedRev))
        throw new HttpError(409, 'REVISION_CONFLICT: задача изменилась, прочтите актуальную ревизию');
      const row = tasks.get(id);
      if (changes.title !== undefined) row.title = String(changes.title);
      if (changes.body !== undefined) row.body = String(changes.body);
      if (changes.kind !== undefined) row.kind = String(changes.kind);
      if (changes.area !== undefined) row.area = String(changes.area);
      if (changes.priority !== undefined) row.priority = changes.priority;
      if (changes.project !== undefined) row.project = String(changes.project);
      if (changes.executor !== undefined) row.executor = String(changes.executor);
      if (changes.state !== undefined) row.state = String(changes.state);
      if (changes.doneAt !== undefined) row.doneAt = changes.doneAt;
      if (changes.result !== undefined) row.result = JSON.stringify(changes.result);
      if (changes.author !== undefined) row.author = String(changes.author);
      if (changes.dependsOn !== undefined) row.dependsOn = JSON.stringify(changes.dependsOn);
      if (changes.checklist !== undefined) row.checklist = JSON.stringify(changes.checklist);
      if (changes.docs !== undefined) row.docs = JSON.stringify(changes.docs);
      if (changes.artifacts !== undefined) row.artifacts = JSON.stringify(changes.artifacts);
      if (changes.workerMayTake !== undefined) row.workerMayTake = changes.workerMayTake === true;
      row.rev = Number(row.rev) + 1;
      row.updatedAt = nowMs;
      tasks.set(id, row);
      return taskFromRow(row);
    },
    insertNote(task_id, { kind = 'note', author, text }, createdAt = Date.now()) {
      if (!task_id || !text) throw new HttpError(400, 'Нужен task_id и text заметки');
      const id = String(++noteSeq);
      const n = { id, task_id, kind, author: author ?? null, text, createdAt };
      const arr = notes.get(task_id) ?? [];
      arr.push(n);
      notes.set(task_id, arr);
      return n;
    },
    listNotes(task_id) {
      return (notes.get(task_id) ?? []).map((n) => ({ ...n }));
    },
    insertDoc(task_id, { title, type = 'plan', url, author }, createdAt = Date.now()) {
      if (!task_id || !title || !url || !author)
        throw new HttpError(400, 'Нужен task_id, title, url и author документа');
      const row = { task_id, title, type, url, author, createdAt };
      const t = tasks.get(task_id);
      if (t) {
        t.docs = JSON.stringify([...JSON.parse(t.docs ?? '[]'), row]);
      }
      return row;
    },
    insertArtifact(task_id, { file_id, name, mime, sha256, size, author }, uploadedAt = Date.now()) {
      if (!task_id || !file_id || !name || !author)
        throw new HttpError(400, 'Нужен task_id, file_id, name и author артефакта');
      const row = {
        task_id,
        file_id,
        name,
        mime: mime ?? null,
        sha256: sha256 ?? null,
        size: size ?? null,
        uploadedAt,
        author,
      };
      const t = tasks.get(task_id);
      if (t) {
        t.artifacts = JSON.stringify([...JSON.parse(t.artifacts ?? '[]'), row]);
      }
      return row;
    },
    idempotencyGet(key) {
      const r = idempotency.get(key);
      if (!r) return null;
      return {
        key: r.key,
        operation: r.operation,
        task_id: r.task_id,
        result: JSON.parse(r.result),
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
      };
    },
    idempotencyPut(key, { operation, task_id, result, createdAt, expiresAt }) {
      idempotency.set(key, { key, operation, task_id, result: JSON.stringify(result), createdAt, expiresAt });
      return this.idempotencyGet(key);
    },
    claim(
      id,
      { claimId, claimHolder, claimTtl, _claimExpiresAt, state = 'claimed', executor, queuedAt },
      nowMs = Date.now(),
    ) {
      const current = this.getTask(id);
      if (!current) throw new HttpError(404, 'Задача не найдена');
      const row = tasks.get(id);
      const newClaimId = claimId || `claim-${Date.now()}`;
      const ttlMs = claimTtl !== undefined ? Number(claimTtl) : 600000;
      row.claimId = newClaimId;
      row.claimHolder = claimHolder ?? current.author;
      row.claimTtl = ttlMs;
      row.claimExpiresAt = nowMs + ttlMs;
      row.state = state;
      row.executor = executor ?? current.executor;
      row.queuedAt = queuedAt ?? null;
      row.rev = Number(row.rev) + 1;
      row.updatedAt = nowMs;
      tasks.set(id, row);
      return taskFromRow(row);
    },
    expireStaleClaims(nowMs = Date.now()) {
      const expired = [];
      for (const [id, row] of tasks) {
        if (
          (row.state === 'claimed' || row.state === 'in-progress') &&
          row.claimExpiresAt &&
          row.claimExpiresAt < nowMs
        ) {
          row.state = 'open';
          row.claimId = null;
          row.claimHolder = null;
          row.claimTtl = null;
          row.claimExpiresAt = null;
          row.rev = Number(row.rev) + 1;
          row.updatedAt = nowMs;
          tasks.set(id, row);
          expired.push({ id, claimId: row.claimId, claimHolder: row.claimHolder });
        }
      }
      return expired;
    },
    resetClaimsOnStart(nowMs = Date.now()) {
      let count = 0;
      for (const [id, row] of tasks) {
        if (row.state === 'claimed' || row.state === 'in-progress') {
          row.state = 'open';
          row.claimId = null;
          row.claimHolder = null;
          row.claimTtl = null;
          row.claimExpiresAt = null;
          row.rev = Number(row.rev) + 1;
          row.updatedAt = nowMs;
          tasks.set(id, row);
          count++;
        }
      }
      return count;
    },
    clearClaimFields(id, state, nowMs, rev, { doneAt = null, result = null } = {}) {
      const current = this.getTask(id);
      if (!current) throw new HttpError(404, 'Задача не найдена');
      if (Number(current.rev) !== Number(rev))
        throw new HttpError(409, 'REVISION_CONFLICT: задача изменилась, прочтите актуальную ревизию');
      const row = tasks.get(id);
      row.state = state;
      row.claimId = null;
      row.claimHolder = null;
      row.claimTtl = null;
      row.claimExpiresAt = null;
      row.doneAt = doneAt;
      row.result = result ? JSON.stringify(result) : null;
      row.rev = Number(row.rev) + 1;
      row.updatedAt = nowMs;
      tasks.set(id, row);
      return taskFromRow(row);
    },
    /** prepareDependencies (doc:135) — фейковый адаптер не реализует подготовку цепочки зависимостей. */
    prepareDependencies() {
      throw new HttpError(501, 'prepareDependencies не поддерживается адаптером compatible', 'UNSUPPORTED');
    },

    stats() {
      return { tasks: tasks.size };
    },
    backup() {
      return { file: null, size: 0, at: new Date().toISOString() };
    },
    close() {},
  };
}
