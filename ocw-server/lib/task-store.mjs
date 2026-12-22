/**
 * TaskService v1 — встроенное хранилище задач (builtin/sqlite).
 * <DATA_DIR>/dev.db, отдельные таблицы ts_*, один writer — OCW сервер.
 * node:sqlite, WAL режим, busy retry при SQLITE_BUSY/SQLITE_BUSY_SNAPSHOT,
 * идемпотентные миграции (только добавление колонок, данные не удаляются).
 * Отдельный экземпляр подключения к тому же файлу dev.db, что и store/command-journal.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from './util.mjs';

const { DatabaseSync } = await import('node:sqlite');

const SCHEMA_VERSION = '1';
const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const BUSY_CODES = new Set(['SQLITE_BUSY', 'SQLITE_BUSY_SNAPSHOT']);
const PAUSE_MS = 25;

/** Ожидаемые колонки таблиц (имя → определение SQL). Порядок важен для CREATE TABLE. */
const COLUMNS = {
  ts_tasks: {
    id: 'text primary key',
    title: 'text not null',
    body: "text not null default ''",
    kind: "text not null default 'feature'",
    area: 'text',
    priority: 'integer not null default 1',
    project: 'text',
    executor: 'text',
    state: "text not null default 'open'",
    rev: 'integer not null default 1',
    claim_id: 'text',
    claim_holder: 'text',
    claim_ttl: 'integer',
    claim_expires_at: 'integer',
    queued_at: 'integer',
    created_at: 'integer not null',
    updated_at: 'integer not null',
    done_at: 'integer',
    result: 'text',
    author: 'text not null',
    depends_on: "text not null default '[]'",
    checklist: "text not null default '[]'",
    docs: "text not null default '[]'",
    artifacts: "text not null default '[]'",
    worker_may_take: 'integer not null default 1',
  },
  ts_notes: {
    id: 'integer primary key autoincrement',
    task_id: 'text not null references ts_tasks(id) on delete cascade',
    kind: "text not null default 'note'",
    author: 'text',
    text: 'text not null',
    created_at: 'integer not null',
  },
  ts_docs: {
    id: 'integer primary key autoincrement',
    task_id: 'text not null references ts_tasks(id) on delete cascade',
    title: 'text not null',
    type: "text not null default 'plan'",
    url: 'text not null',
    author: 'text not null',
    created_at: 'integer not null',
  },
  ts_artifacts: {
    id: 'integer primary key autoincrement',
    task_id: 'text not null references ts_tasks(id) on delete cascade',
    file_id: 'text not null',
    name: 'text not null',
    mime: 'text',
    sha256: 'text',
    size: 'integer',
    uploaded_at: 'integer not null',
    author: 'text not null',
  },
  ts_idempotency: {
    key: 'text primary key',
    operation: 'text not null',
    task_id: 'text not null',
    result: 'text not null',
    created_at: 'integer not null',
    expires_at: 'integer not null',
  },
  ts_meta: {
    key: 'text primary key',
    value: 'text not null',
  },
};

/** Индексы (CREATE INDEX IF NOT EXISTS). */
const INDEXES = [
  'create index if not exists ts_tasks_state on ts_tasks(state)',
  'create index if not exists ts_tasks_project on ts_tasks(project)',
  'create index if not exists ts_tasks_executor on ts_tasks(executor)',
  'create index if not exists ts_tasks_updated_at on ts_tasks(updated_at)',
  'create index if not exists ts_tasks_queued_at on ts_tasks(queued_at)',
  'create index if not exists ts_notes_task on ts_notes(task_id, created_at)',
  'create index if not exists ts_docs_task on ts_docs(task_id)',
  'create index if not exists ts_artifacts_task on ts_artifacts(task_id)',
  'create index if not exists ts_idempotency_task on ts_idempotency(task_id, created_at)',
];

function createTableSql(name, cols) {
  const parts = [];
  for (const [col, def] of Object.entries(cols)) {
    parts.push(`  ${col} ${def}`);
  }
  return `create table if not exists ${name} (\n${parts.join(',\n')}\n);`;
}

/** Блокирующая пауза (sync API, без timer'ов). */
function sleepMs(ms) {
  const start = Date.now();
  while (Date.now() - start < ms) {}
}

/**
 * Выполнить fn с bounded busy retry.
 * При SQLITE_BUSY / SQLITE_BUSY_SNAPSHOT повторять до busyTimeoutMs с паузой PAUSE_MS.
 * Иные ошибки пробрасываются сразу.
 */
function withBusyRetry(db, fn, busyTimeoutMs) {
  const start = Date.now();
  for (;;) {
    try {
      return fn();
    } catch (e) {
      const code = e.code ?? String(e.message ?? '');
      if (!BUSY_CODES.has(code)) throw e;
      const elapsed = Date.now() - start;
      if (elapsed >= busyTimeoutMs) throw e;
      sleepMs(PAUSE_MS);
    }
  }
}

/** Подготовленное выражение с busy retry на run/get/all. */
function prepareWithRetry(db, sql, busyTimeoutMs) {
  const stmt = db.prepare(sql);
  return {
    run(...args) {
      return withBusyRetry(db, () => stmt.run(...args), busyTimeoutMs);
    },
    get(...args) {
      return withBusyRetry(db, () => stmt.get(...args), busyTimeoutMs);
    },
    all(...args) {
      return withBusyRetry(db, () => stmt.all(...args), busyTimeoutMs);
    },
  };
}

/** Превращает строку задачи в объект Task с распарсенными JSON-полями. */
function taskRowToTask(r) {
  if (!r) return null;
  return {
    id: r.id,
    title: r.title,
    body: r.body,
    kind: r.kind,
    area: r.area,
    priority: r.priority,
    project: r.project,
    executor: r.executor,
    state: r.state,
    rev: r.rev,
    claimId: r.claim_id,
    claimHolder: r.claim_holder,
    claimTtl: r.claim_ttl,
    claimExpiresAt: r.claim_expires_at,
    queuedAt: r.queued_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    doneAt: r.done_at,
    result: r.result ? JSON.parse(r.result) : null,
    author: r.author,
    dependsOn: JSON.parse(r.depends_on ?? '[]'),
    checklist: JSON.parse(r.checklist ?? '[]'),
    docs: JSON.parse(r.docs ?? '[]'),
    artifacts: JSON.parse(r.artifacts ?? '[]'),
    workerMayTake: r.worker_may_take !== undefined ? r.worker_may_take === 1 : true,
  };
}

/**
 * Открыть TaskService v1 хранилище задач.
 * @param {string} dataDir — DATA_DIR OCW сервера (будет создан рекурсивно).
 * @param {{ busyTimeoutMs?: number }} opts
 * @returns {{ db, tx, getTask, listTasks, insertTask, updateTask, insertNote, listNotes, insertDoc, insertArtifact, idempotencyGet, idempotencyPut, claim, close, stats }}
 */
export function openTaskStore(dataDir, { busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.chmodSync(dataDir, 0o700); // только владелец может заходить в папку с данными OCW
  const dbPath = path.join(dataDir, 'dev.db');
  const db = new DatabaseSync(dbPath);
  db.exec('pragma journal_mode = wal');
  db.exec('pragma foreign_keys = off');
  if (fs.existsSync(dbPath)) fs.chmodSync(dbPath, 0o600); // только владелец читает/пишет dev.db

  // Дизайн: единственный владелец и писатель этого файла dev.db — OCW сервер.
  // node:sqlite не защищает от одновременной записи несколькими процессами в один файл
  // (multiwriter не поддерживается), поэтому на одном DATA_DIR должен работать только
  // один экземпляр OCW сервера. Бэкап/восстановление через task-store.backup/restore
  // производятся пока сервер остановлен.

  // -------- схема: таблицы (идемпотентно) --------
  for (const [name, cols] of Object.entries(COLUMNS)) {
    db.exec(createTableSql(name, cols));
  }

  // -------- версия схемы в ts_meta --------
  const getMeta = prepareWithRetry(db, 'select value from ts_meta where key = ?', busyTimeoutMs);
  const setMeta = prepareWithRetry(
    db,
    `insert into ts_meta (key, value) values (?, ?)
      on conflict(key) do update set value = excluded.value`,
    busyTimeoutMs,
  );
  const current = getMeta.get('schema_version');
  if (!current) {
    setMeta.run('schema_version', SCHEMA_VERSION);
  }

  // -------- миграция колонок: только добавить отсутствующие, не удалять данные --------
  for (const [table, expectedCols] of Object.entries(COLUMNS)) {
    const existing = db
      .prepare(`pragma table_info(${table})`)
      .all()
      .map((r) => r.name);
    for (const [col, def] of Object.entries(expectedCols)) {
      if (!existing.includes(col)) {
        db.exec(`alter table ${table} add column ${col} ${def};`);
      }
    }
  }

  // -------- индексы (идемпотентно, после миграции колонок) --------
  for (const sql of INDEXES) {
    db.exec(sql);
  }

  // -------- транзакция --------
  let transactionTail = Promise.resolve();
  const tx = (fn) => {
    const result = transactionTail.then(async () => {
      db.exec('begin');
      try {
        const value = await fn();
        db.exec('commit');
        return value;
      } catch (error) {
        try {
          db.exec('rollback');
        } catch {}
        throw error;
      }
    });
    transactionTail = result.catch(() => {});
    return result;
  };

  // -------- prepared statements --------
  const insertTaskStmt = prepareWithRetry(
    db,
    `insert into ts_tasks (id, title, body, kind, area, priority, project, executor, state, rev,
       claim_id, claim_holder, claim_ttl, claim_expires_at, queued_at, created_at, updated_at, done_at,
       result, author, depends_on, checklist, docs, artifacts, worker_may_take)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    busyTimeoutMs,
  );
  const getTaskStmt = prepareWithRetry(db, `select * from ts_tasks where id = ?`, busyTimeoutMs);
  const updateTaskStmt = prepareWithRetry(
    db,
    `update ts_tasks set title = coalesce(?, title), body = coalesce(?, body), kind = coalesce(?, kind),
      area = coalesce(?, area), priority = coalesce(?, priority), project = coalesce(?, project),
      executor = coalesce(?, executor), state = coalesce(?, state), rev = rev + 1,
      claim_id = coalesce(?, claim_id), claim_holder = coalesce(?, claim_holder),
      claim_ttl = coalesce(?, claim_ttl), claim_expires_at = coalesce(?, claim_expires_at),
      queued_at = coalesce(?, queued_at), updated_at = ?, done_at = coalesce(?, done_at),
      result = coalesce(?, result), author = coalesce(?, author), depends_on = coalesce(?, depends_on),
      checklist = coalesce(?, checklist), docs = coalesce(?, docs), artifacts = coalesce(?, artifacts),
      worker_may_take = coalesce(?, worker_may_take)
     where id = ? and rev = ?`,
    busyTimeoutMs,
  );
  const insertNoteStmt = prepareWithRetry(
    db,
    `insert into ts_notes (task_id, kind, author, text, created_at)
     values (?, ?, ?, ?, ?)`,
    busyTimeoutMs,
  );
  const listNotesStmt = prepareWithRetry(
    db,
    `select * from ts_notes where task_id = ? order by created_at asc`,
    busyTimeoutMs,
  );
  const insertDocStmt = prepareWithRetry(
    db,
    `insert into ts_docs (task_id, title, type, url, author, created_at)
     values (?, ?, ?, ?, ?, ?)`,
    busyTimeoutMs,
  );
  const insertArtifactStmt = prepareWithRetry(
    db,
    `insert into ts_artifacts (task_id, file_id, name, mime, sha256, size, uploaded_at, author)
     values (?, ?, ?, ?, ?, ?, ?, ?)`,
    busyTimeoutMs,
  );
  const idempotencyGetStmt = prepareWithRetry(db, `select * from ts_idempotency where key = ?`, busyTimeoutMs);
  const idempotencyPutStmt = prepareWithRetry(
    db,
    `insert into ts_idempotency (key, operation, task_id, result, created_at, expires_at)
     values (?, ?, ?, ?, ?, ?)
     on conflict(key) do update set operation = excluded.operation, task_id = excluded.task_id,
       result = excluded.result, created_at = excluded.created_at, expires_at = excluded.expires_at`,
    busyTimeoutMs,
  );

  const clearClaimFieldsStmt = prepareWithRetry(
    db,
    `update ts_tasks set
      claim_id = null, claim_holder = null, claim_ttl = null, claim_expires_at = null,
      state = ?, rev = rev + 1, updated_at = ?,
      done_at = coalesce(?, done_at), result = coalesce(?, result)
     where id = ? and rev = ?`,
    busyTimeoutMs,
  );

  const COUNT_STATE = 'select count(*) c from ts_tasks';

  return {
    /** Экземпляр подключения node:sqlite (отдельный от store/command-journal). */
    db,
    /** Выполнить fn в транзакции begin/commit/rollback. */
    tx,

    /** Получить задачу по id или null. */
    getTask(id) {
      return taskRowToTask(getTaskStmt.get(id));
    },

    /**
     * Список задач с фильтрами и сортировкой.
     * @param {{ state?, project?, executor?, sort?, limit?, offset? }} filter
     */
    async listTasks({ state, project, executor, sort = 'updated_at', limit, offset } = {}) {
      await this.expireStaleClaims();
      let sql = 'select * from ts_tasks';
      const params = [];
      const wheres = [];
      if (state !== undefined) {
        wheres.push('state = ?');
        params.push(state);
      }
      if (project !== undefined) {
        wheres.push('project = ?');
        params.push(project);
      }
      if (executor !== undefined) {
        wheres.push('executor = ?');
        params.push(executor);
      }
      if (wheres.length) sql += ' where ' + wheres.join(' and ');
      const orderMap = {
        updated_at: 'updated_at desc',
        created_at: 'created_at desc',
        queued_at: 'queued_at asc, id asc',
        priority: 'priority desc, updated_at desc',
      };
      sql += ' order by ' + (orderMap[sort] ?? orderMap.updated_at);
      if (limit !== undefined) {
        sql += ' limit ?';
        params.push(Math.trunc(limit));
      }
      if (offset !== undefined) {
        sql += ' offset ?';
        params.push(Math.trunc(offset));
      }
      // listTasksStmt подготовлен без WHERE — динамический фильтр готовим по запросу.
      const stmt = db.prepare(sql);
      const rows = withBusyRetry(db, () => stmt.all(...params), busyTimeoutMs);
      return rows.map(taskRowToTask);
    },

    /** Создать задачу. rev = 1, created_at/updated_at = now. */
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
      insertTaskStmt.run(
        id,
        title,
        body,
        kind,
        area ?? null,
        priority,
        project ?? null,
        executor ?? null,
        state,
        rev,
        claimId ?? null,
        claimHolder ?? null,
        claimTtl ?? null,
        claimExpiresAt ?? null,
        queuedAt ?? null,
        now,
        updatedAt ?? now,
        doneAt ?? null,
        result ?? null,
        author,
        JSON.stringify(dependsOn),
        JSON.stringify(checklist),
        JSON.stringify(docs),
        JSON.stringify(artifacts),
        workerMayTake === false ? 0 : 1,
      );
      return this.getTask(id);
    },

    /**
     * Обновить задачу с оптимистичной блокировкой по ревизии.
     * expectedRev — ожидаемая ревизия; если текущая не совпадает — 409 REVISION_CONFLICT.
     * При успехе rev инкрементируется, updatedAt обновляется.
     */
    updateTask(id, changes, expectedRev, now = Date.now()) {
      const current = this.getTask(id);
      if (!current) throw new HttpError(404, 'Задача не найдена');
      if (Number(current.rev) !== Number(expectedRev))
        throw new HttpError(409, 'REVISION_CONFLICT: задача изменилась, прочтите актуальную ревизию');

      const changed = updateTaskStmt.run(
        changes.title ?? null,
        changes.body ?? null,
        changes.kind ?? null,
        changes.area ?? null,
        changes.priority ?? null,
        changes.project ?? null,
        changes.executor ?? null,
        changes.state ?? null,
        changes.claimId ?? null,
        changes.claimHolder ?? null,
        changes.claimTtl ?? null,
        changes.claimExpiresAt ?? null,
        changes.queuedAt ?? null,
        now,
        changes.doneAt ?? null,
        changes.result ?? null,
        changes.author ?? null,
        changes.dependsOn !== undefined ? JSON.stringify(changes.dependsOn) : null,
        changes.checklist !== undefined ? JSON.stringify(changes.checklist) : null,
        changes.docs !== undefined ? JSON.stringify(changes.docs) : null,
        changes.artifacts !== undefined ? JSON.stringify(changes.artifacts) : null,
        changes.workerMayTake !== undefined ? (changes.workerMayTake === false ? 0 : 1) : null,
        id,
        expectedRev,
      );
      if (changed.changes === 0) throw new HttpError(409, 'REVISION_CONFLICT: задача изменилась');
      return this.getTask(id);
    },

    /** Добавить заметку (note) к задаче. */
    insertNote(task_id, { kind = 'note', author, text }, createdAt = Date.now()) {
      if (!task_id || !text) throw new HttpError(400, 'Нужен task_id и text заметки');
      insertNoteStmt.run(task_id, kind, author ?? null, text, createdAt);
      return this.listNotes(task_id).pop();
    },

    /** Список заметок задачи. */
    listNotes(task_id) {
      return listNotesStmt.all(task_id).map((r) => ({
        id: r.id,
        task_id: r.task_id,
        kind: r.kind,
        author: r.author,
        text: r.text,
        createdAt: r.created_at,
      }));
    },

    /** Добавить ссылку на документ (doc:NN и т.п.). */
    insertDoc(task_id, { title, type = 'plan', url, author }, createdAt = Date.now()) {
      if (!task_id || !title || !url || !author)
        throw new HttpError(400, 'Нужен task_id, title, url и author документа');
      insertDocStmt.run(task_id, title, type, url, author, createdAt);
      return {
        task_id,
        title,
        type,
        url,
        author,
        createdAt,
      };
    },

    /** Добавить ссылку на артефакт (файл/сборку/отчёт). */
    insertArtifact(task_id, { file_id, name, mime, sha256, size, author }, uploadedAt = Date.now()) {
      if (!task_id || !file_id || !name || !author)
        throw new HttpError(400, 'Нужен task_id, file_id, name и author артефакта');
      insertArtifactStmt.run(task_id, file_id, name, mime ?? null, sha256 ?? null, size ?? null, uploadedAt, author);
      return {
        task_id,
        file_id,
        name,
        mime,
        sha256,
        size,
        uploadedAt,
        author,
      };
    },

    /** Получить результат по ключу идемпотентности или null. */
    idempotencyGet(key) {
      const r = idempotencyGetStmt.get(key);
      if (!r) return null;
      return {
        key: r.key,
        operation: r.operation,
        task_id: r.task_id,
        result: JSON.parse(r.result),
        createdAt: r.created_at,
        expiresAt: r.expires_at,
      };
    },

    /** Сохранить/обновить результат по ключу идемпотентности. */
    idempotencyPut(key, { operation, task_id, result, createdAt, expiresAt }) {
      idempotencyPutStmt.run(key, operation, task_id, JSON.stringify(result), createdAt, expiresAt);
      return this.idempotencyGet(key);
    },

    // Открытую задачу тоже можно захватить. Снимаем допуск в той же транзакции.
    withdraw(id, { expectedRev, expectedQueuedAt }, actor) {
      return tx(() => {
        const now = Date.now();
        const result = db
          .prepare(
            `update ts_tasks set state='open',queued_at=null,worker_may_take=0,rev=rev+1,updated_at=?
          where id=? and rev=? and queued_at=? and state='queued' and worker_may_take=1
          and claim_id is null and claim_holder is null and claim_ttl is null and claim_expires_at is null`,
          )
          .run(now, id, expectedRev, expectedQueuedAt);
        if (!result.changes) throw new HttpError(409, 'Задача изменилась или уже захвачена');
        this.insertNote(
          id,
          {
            kind: 'system',
            author: actor.name,
            text: 'Снято с очереди с запретом захвата. Администратор OCW ' + actor.id,
          },
          now,
        );
        return this.getTask(id);
      });
    },

    /**
     * Зарезервировать/обновить claim поля задачи (claimId, холдер, TTL, состояние).
     * Вызывается внутри транзакции вызывающей стороной при atomic claim.
     */
    claim(
      id,
      { expectedRev, claimId, claimHolder, claimTtl, claimExpiresAt, state = 'claimed', executor, queuedAt },
      now = Date.now(),
    ) {
      const current = this.getTask(id);
      if (!current) throw new HttpError(404, 'Задача не найдена');
      // Между проверкой допуска и входом в транзакцию задачу могли снять.
      if (expectedRev !== undefined && current.rev !== expectedRev)
        throw new HttpError(409, 'Задача изменилась до захвата');
      const changed = updateTaskStmt.run(
        null,
        null,
        null,
        null,
        null,
        null,
        executor ?? null,
        state,
        claimId ?? null,
        claimHolder ?? null,
        claimTtl ?? null,
        claimExpiresAt ?? null,
        queuedAt ?? null,
        now,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        id,
        current.rev,
      );
      if (changed.changes === 0) throw new HttpError(409, 'REVISION_CONFLICT при claim');
      return this.getTask(id);
    },

    /** Сбросить истёкшие аренды claim (lazy expiration). */
    async expireStaleClaims(now = Date.now()) {
      const expired = db
        .prepare(
          `select id, rev, claim_id, claim_holder from ts_tasks
           where state in ('claimed', 'in-progress')
             and claim_expires_at is not null
             and claim_expires_at < ?`,
        )
        .all(now);
      const results = [];
      for (const row of expired) {
        try {
          await this.tx(() => {
            updateTaskStmt.run(
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              'open',
              null,
              null,
              null,
              null,
              null,
              now,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              row.id,
              row.rev,
            );
            insertNoteStmt.run(
              row.id,
              'system',
              'system',
              `аренда claim истекла (holder=${row.claim_holder}, claimId=${row.claim_id}), задача возвращена в open`,
              now,
            );
          });
          results.push({ id: row.id, claimId: row.claim_id, claimHolder: row.claim_holder });
        } catch {
          // конфликт ревизии при параллельном сбросе — пропускаем, другая транзакция уже обработала
        }
      }
      return results;
    },

    /**
     * Сбросить все аренды claim при старте сервера (§3.3/§5.6 TaskService v1).
     * Все задачи в состояниях claimed/in-progress переводятся в open, claim-поля очищаются,
     * ревизия инкрементируется, добавляется системная заметка. Задачи в finished не трогаются.
     * @param {number} [now] — метка времени для updated_at/created_at заметки.
     * @returns {number} количество сброшенных claim.
     */
    async resetClaimsOnStart(now = Date.now()) {
      const rows = db
        .prepare(
          `select id, rev, claim_id, claim_holder from ts_tasks
           where state in ('claimed', 'in-progress')`,
        )
        .all();
      let count = 0;
      for (const row of rows) {
        try {
          await this.tx(() => {
            clearClaimFieldsStmt.run('open', now, null, null, row.id, row.rev);
            insertNoteStmt.run(row.id, 'system', 'ocw-server', `claim сброшен при перезапуске сервера`, now);
          });
          count++;
        } catch {
          // конфликт ревизии при параллельном сбросе — пропускаем, другая транзакция уже обработала
        }
      }
      return count;
    },

    /** Очистить поля claim и установить состояние (используется finish/release). */
    clearClaimFields(id, state, now, rev, { doneAt = null, result = null } = {}) {
      const current = this.getTask(id);
      if (!current) throw new HttpError(404, 'Задача не найдена');
      if (Number(current.rev) !== Number(rev))
        throw new HttpError(409, 'REVISION_CONFLICT: задача изменилась, прочтите актуальную ревизию');
      const resultSql = result !== null && result !== undefined ? JSON.stringify(result) : null;
      const changed = clearClaimFieldsStmt.run(state, now, doneAt, resultSql, id, rev);
      if (changed.changes === 0) throw new HttpError(409, 'REVISION_CONFLICT: задача изменилась');
      return this.getTask(id);
    },

    /**
     * prepareDependencies (doc:135 §1.7, §5) — атомарная подготовка цепочки зависимостей для queado-цели.
     * Собирает всю транзитивную цепочку незавершённых prerequisites (топологически, корни первыми,
     * без дублей); завершённые (done/finished) пропускает. Вставляет цепочку и цель в самое начало
     * очереди (queued_at), сохраняя относительный порядок хвоста. Повтор не меняет готовый порядок.
     * Отказ без частичной перестановки: цикл, отсутствующая/отменённая/занятая/чужой исполнитель/
     * недоступный проект/ workerMayTake=false / stale revision.
     * @param {string} targetId — id queued-задачи-цели
     * @param {{ executor?, projects?, expectedRev?, idempotencyKey? }} opts
     * @returns {{ ids: string[], changed: boolean }}
     */
    async prepareDependencies(targetId, { executor, projects, expectedRev, idempotencyKey } = {}) {
      return this.tx(async () => {
        if (idempotencyKey) {
          const cached = this.idempotencyGet(idempotencyKey);
          if (cached && cached.expiresAt > Date.now()) {
            if (cached.task_id !== targetId || cached.operation !== 'prepareDependencies')
              throw new HttpError(409, 'Ключ идемпотентности занят другой операцией');
            return cached.result;
          }
        }
        const target = this.getTask(targetId);
        if (!target) throw new HttpError(404, 'Задача не найдена');
        if (expectedRev !== undefined && Number(target.rev) !== Number(expectedRev))
          throw new HttpError(
            409,
            'REVISION_CONFLICT: задача изменилась, прочтите актуальную ревизию',
            'REVISION_CONFLICT',
          );
        if (target.state !== 'queued') throw new HttpError(409, `Задача #${targetId} не в очереди`);
        if (!target.workerMayTake) throw new HttpError(409, `Воркеру запрещено брать #${targetId}`);

        const chain = [];
        const visited = new Set();
        const visiting = new Set();

        const visit = (taskId) => {
          if (visiting.has(taskId)) throw new HttpError(409, `Цикл зависимостей у #${taskId}`);
          if (visited.has(taskId)) return;
          const task = this.getTask(taskId);
          if (!task) throw new HttpError(409, `Зависимость #${taskId} отсутствует`);
          if (task.state === 'finished' || task.state === 'done') return; // завершённые пропускаем
          if (projects && task.project && !projects.includes(task.project))
            throw new HttpError(409, `Проект ${task.project} задачи #${task.id} недоступен воркеру`);
          if (!task.workerMayTake) throw new HttpError(409, `Воркеру запрещено брать #${task.id}`);
          if (task.state === 'dropped') throw new HttpError(409, `Зависимость #${task.id} отменена (dropped)`);
          if (task.state === 'claimed' || task.state === 'in-progress' || task.state === 'review')
            throw new HttpError(409, `Предшественник #${task.id} недоступен (${task.state})`);
          if (executor && task.executor && task.executor !== executor)
            throw new HttpError(409, `Задача #${task.id} адресована ${task.executor}`);
          visiting.add(taskId);
          for (const depId of task.dependsOn) visit(depId);
          visiting.delete(taskId);
          visited.add(taskId);
          chain.push(task);
        };

        visit(targetId);

        const now = Date.now();
        const minRow = this.db
          .prepare("select min(queued_at) n from ts_tasks where state = 'queued' and queued_at is not null")
          .get();
        const base = Math.min(now, (minRow && minRow.n) ?? now) - chain.length;

        // Готовый порядок проверяем по фактическому началу очереди.
        const head = this.db
          .prepare("select id from ts_tasks where state = 'queued' order by queued_at asc, id asc limit ?")
          .all(chain.length);
        const readyOrder = chain.every((task, i) => task.state === 'queued' && head[i]?.id === task.id);
        if (readyOrder) {
          const result = { ids: chain.map((t) => t.id), changed: false };
          if (idempotencyKey) {
            this.idempotencyPut(idempotencyKey, {
              operation: 'prepareDependencies',
              task_id: targetId,
              result,
              createdAt: now,
              expiresAt: now + 24 * 60 * 60 * 1000,
            });
          }
          return result;
        }

        const setQueuedStmt = prepareWithRetry(
          this.db,
          `update ts_tasks set state = 'queued', queued_at = ?, updated_at = ?, rev = rev + 1 where id = ? and rev = ?`,
          DEFAULT_BUSY_TIMEOUT_MS,
        );

        chain.forEach((task, i) => {
          const wantQueuedAt = base + i;
          if (task.state === 'queued' && task.queuedAt === wantQueuedAt) return;
          const changed = setQueuedStmt.run(wantQueuedAt, now, task.id, task.rev);
          if (changed.changes === 0) throw new HttpError(409, `REVISION_CONFLICT при подготовке #${task.id}`);
        });

        const result = { ids: chain.map((t) => t.id), changed: true };
        if (idempotencyKey) {
          this.idempotencyPut(idempotencyKey, {
            operation: 'prepareDependencies',
            task_id: targetId,
            result,
            createdAt: now,
            expiresAt: now + 24 * 60 * 60 * 1000,
          });
        }
        return result;
      });
    },

    /** Статистика для /ready и логов. */
    stats() {
      const tasks = db.prepare(COUNT_STATE).get().c;
      return { tasks };
    },

    /**
     * Резервная копия файла задач dev.db.
     * Копирует dev.db в destDir под именем task-YYYYMMDDHHMMSS.db.
     * destDir по умолчанию — dataDir/task-backup (соответствует config.tasksBackupDir / OCW_TASKS_BACKUP_DIR).
     * Сервер должен быть остановлен во время копирования, чтобы файл был консистентным.
     * @param {string} [destDir] — папка для бэкапа (по умолчанию <dataDir>/task-backup)
     * @returns {{ file: string, size: number, at: string }}
     */
    backup(destDir) {
      destDir = destDir || path.join(dataDir, 'task-backup');
      fs.mkdirSync(destDir, { recursive: true });
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const stamp =
        `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
        `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const file = path.join(destDir, `task-${stamp}.db`);
      fs.copyFileSync(dbPath, file);
      const st = fs.statSync(file);
      return { file, size: st.size, at: now.toISOString() };
    },

    /** Закрыть соединение с БД. */
    close() {
      db.close();
    },
  };
}
