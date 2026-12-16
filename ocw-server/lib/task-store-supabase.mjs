/**
 * TaskService v1 — Supabase storage port (builtin/supabase).
 * <DATA_DIR>/dev.db не нужен. Хранилище — Supabase (Postgres) через REST API
 * с service-role ключом на сервере. service-role секрет не попадает в браузер,
 * runner session и логи.
 *
 * Интерфейс совместим с openTaskStore() из task-store.mjs:
 *   db, tx, getTask, listTasks, insertTask, updateTask, insertNote, listNotes,
 *   insertDoc, insertArtifact, idempotencyGet, idempotencyPut, claim,
 *   expireStaleClaims, resetClaimsOnStart, clearClaimFields, stats, backup, close
 *
 * Все мутирующие операции выполняются через Postgres RPC функции (migrations/001_init.sql):
 * ts_claim, ts_update_task, ts_clear_claim_fields, ts_expire_stale_claims,
 * ts_reset_claims_on_start, ts_create_task, ts_insert_note, ts_insert_doc,
 * ts_insert_artifact, ts_idempotency_get, ts_idempotency_put.
 * Это даёт атомарность claim/lease/fencing и оптимистичную блокировку по ревизии
 * без przeтеkania SQL диалекта в scheduler.
 */
import { HttpError } from './util.mjs';
import fs from 'node:fs';
import path from 'node:path';

/** Превращает строку Supabase в объект Task. */
function taskRowToTask(r) {
  if (!r) return null;
  return {
    id: r.id,
    title: r.title,
    body: r.body ?? '',
    kind: r.kind ?? 'feature',
    area: r.area ?? null,
    priority: r.priority ?? 1,
    project: r.project ?? null,
    executor: r.executor ?? null,
    state: r.state ?? 'open',
    rev: Number(r.rev ?? 1),
    claimId: r.claim_id ?? null,
    claimHolder: r.claim_holder ?? null,
    claimTtl: r.claim_ttl ?? null,
    claimExpiresAt: r.claim_expires_at ?? null,
    queuedAt: r.queued_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    doneAt: r.done_at ?? null,
    result: r.result ? JSON.parse(r.result) : null,
    author: r.author ?? null,
    dependsOn: JSON.parse(r.depends_on ?? '[]'),
    checklist: JSON.parse(r.checklist ?? '[]'),
    docs: JSON.parse(r.docs ?? '[]'),
    artifacts: JSON.parse(r.artifacts ?? '[]'),
    // workerMayTake=true по умолчанию (doc:135 §1.7); колонка БД может отсутствовать у старых развёртываний.
    workerMayTake: r.worker_may_take !== undefined ? r.worker_may_take === true : true,
  };
}

function noteRowToNote(r) {
  return {
    id: r.id,
    task_id: r.task_id,
    kind: r.kind ?? 'note',
    author: r.author ?? null,
    text: r.text,
    createdAt: r.created_at,
  };
}

async function checkSupabaseResponse(res, op) {
  const body = await res.text().catch(() => '');
  if (!res.ok) {
    throw new HttpError(
      res.status >= 500 ? 503 : res.status,
      `Supabase ${op} failed: ${res.status} ${body.slice(0, 200)}`,
      res.status >= 500 ? 'SOURCE_UNAVAILABLE' : undefined,
    );
  }
  try {
    return JSON.parse(body || 'null');
  } catch {
    return body;
  }
}

export function openTaskStoreSupabase(config = {}) {
  const { supabaseUrl, serviceRoleKey } = config;

  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error('openTaskStoreSupabase: нужны supabaseUrl и serviceRoleKey');
  }

  const base = supabaseUrl.replace(/\/$/, '');
  const rest = `${base}/rest/v1`;
  const headers = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Prefer: 'return=representation',
  };

  /** Вызов Postgres RPC функции через Supabase REST. */
  async function rpc(name, payload) {
    const res = await fetch(`${rest}/rpc/${name}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload ?? {}),
    });
    return checkSupabaseResponse(res, `rpc/${name}`);
  }

  /** GET запрос к таблице Supabase. */
  async function getTable(table, query = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) qs.set(k, String(v));
    }
    const res = await fetch(`${rest}/${table}?${qs}`, { headers });
    return checkSupabaseResponse(res, `GET ${table}`);
  }

  // -------- чтение --------

  async function getTask(id) {
    const rows = await getTable('ts_tasks', { id: `eq.${id}`, select: '*' });
    if (!Array.isArray(rows) || rows.length === 0) return null;
    return taskRowToTask(rows[0]);
  }

  function listTasks({ state, project, executor, sort = 'updated_at', limit, offset } = {}) {
    const query = { select: '*', order: 'updated_at.desc' };
    if (state !== undefined) query.state = `eq.${state}`;
    if (project !== undefined) query.project = `eq.${project}`;
    if (executor !== undefined) query.executor = `eq.${executor}`;
    if (limit !== undefined) query.limit = String(Math.trunc(limit));
    if (offset !== undefined) query.offset = String(Math.trunc(offset));
    // Приоритетная сортировка обращается в JS после загрузки, т.к. REST порядок простой.
    return getTable('ts_tasks', query).then((rows) => {
      let list = (Array.isArray(rows) ? rows : []).map(taskRowToTask);
      const orderMap = {
        updated_at: (a, b) => b.updatedAt - a.updatedAt,
        created_at: (a, b) => b.createdAt - a.createdAt,
        queued_at: (a, b) => (a.queuedAt ?? 0) - (b.queuedAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        priority: (a, b) => b.priority - a.priority || b.updatedAt - a.updatedAt,
      };
      const cmp = orderMap[sort] ?? orderMap.updated_at;
      list.sort(cmp);
      if (offset !== undefined) list = list.slice(Math.trunc(offset));
      if (limit !== undefined) list = list.slice(0, Math.trunc(limit));
      return list;
    });
  }

  // -------- транзакция (атомарность через RPC) --------

  const tx = async (fn) => fn();

  // -------- запись --------

  async function insertTask({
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
    _claimId,
    _claimHolder,
    _claimTtl,
    _claimExpiresAt,
    queuedAt,
    createdAt,
    updatedAt,
    _doneAt,
    _result,
    author,
    dependsOn = [],
    checklist = [],
    docs = [],
    artifacts = [],
    workerMayTake = true,
  }) {
    if (!id || !title || !author) throw new HttpError(400, 'Нужен id, title и author задачи');
    const nowMs = createdAt ?? Date.now();
    const rows = await rpc('ts_create_task', {
      p_id: id,
      p_title: title,
      p_body: body,
      p_kind: kind,
      p_area: area ?? null,
      p_priority: priority,
      p_project: project ?? null,
      p_executor: executor ?? null,
      p_state: state,
      p_rev: rev,
      p_author: author,
      p_depends_on: JSON.stringify(dependsOn),
      p_checklist: JSON.stringify(checklist),
      p_docs: JSON.stringify(docs),
      p_artifacts: JSON.stringify(artifacts),
      p_created_at: nowMs,
      p_updated_at: updatedAt ?? nowMs,
      p_queued_at: queuedAt ?? null,
      p_worker_may_take: workerMayTake !== false,
    });
    return taskRowToTask(Array.isArray(rows) ? rows[0] : rows);
  }

  async function updateTask(id, changes, expectedRev, nowMs = Date.now()) {
    const current = await getTask(id);
    if (!current) throw new HttpError(404, 'Задача не найдена');
    if (Number(current.rev) !== Number(expectedRev))
      throw new HttpError(409, 'REVISION_CONFLICT: задача изменилась, прочтите актуальную ревизию');

    const pChanges = {};
    if (changes.workerMayTake !== undefined) pChanges.worker_may_take = changes.workerMayTake !== false;
    if (changes.title !== undefined) pChanges.title = String(changes.title);
    if (changes.body !== undefined) pChanges.body = String(changes.body);
    if (changes.kind !== undefined) pChanges.kind = String(changes.kind);
    if (changes.area !== undefined) pChanges.area = String(changes.area);
    if (changes.priority !== undefined) pChanges.priority = changes.priority;
    if (changes.project !== undefined) pChanges.project = changes.project ?? null;
    if (changes.executor !== undefined) pChanges.executor = changes.executor ?? null;
    if (changes.state !== undefined) pChanges.state = String(changes.state);
    if (changes.claimId !== undefined) pChanges.claim_id = changes.claimId ?? null;
    if (changes.claimHolder !== undefined) pChanges.claim_holder = changes.claimHolder ?? null;
    if (changes.claimTtl !== undefined) pChanges.claim_ttl = changes.claimTtl;
    if (changes.claimExpiresAt !== undefined) pChanges.claim_expires_at = changes.claimExpiresAt;
    if (changes.queuedAt !== undefined) pChanges.queued_at = changes.queuedAt;
    if (changes.doneAt !== undefined) pChanges.done_at = changes.doneAt;
    if (changes.result !== undefined) pChanges.result = changes.result ?? null;
    if (changes.author !== undefined) pChanges.author = changes.author;
    if (changes.dependsOn !== undefined) pChanges.depends_on = JSON.stringify(changes.dependsOn);
    if (changes.checklist !== undefined) pChanges.checklist = JSON.stringify(changes.checklist);
    if (changes.docs !== undefined) pChanges.docs = JSON.stringify(changes.docs);
    if (changes.artifacts !== undefined) pChanges.artifacts = JSON.stringify(changes.artifacts);

    const rows = await rpc('ts_update_task', {
      p_id: id,
      p_changes: pChanges,
      p_expected_rev: expectedRev,
      p_now: nowMs,
    });
    if (!Array.isArray(rows) || rows.length === 0) throw new HttpError(409, 'REVISION_CONFLICT: задача изменилась');
    return taskRowToTask(rows[0]);
  }

  async function insertNote(task_id, { kind = 'note', author, text }, createdAt = Date.now()) {
    if (!task_id || !text) throw new HttpError(400, 'Нужен task_id и text заметки');
    const id = await rpc('ts_insert_note', {
      p_task_id: task_id,
      p_kind: kind,
      p_author: author ?? null,
      p_text: text,
      p_created_at: createdAt,
    });
    const rows = await getTable('ts_notes', { task_id: `eq.${task_id}`, order: 'created_at.desc', limit: '1' });
    return noteRowToNote(Array.isArray(rows) && rows[0] ? rows[0] : { id, task_id, kind, author, text, createdAt });
  }

  async function listNotes(task_id) {
    const rows = await getTable('ts_notes', { task_id: `eq.${task_id}`, order: 'created_at.asc' });
    return (Array.isArray(rows) ? rows : []).map(noteRowToNote);
  }

  async function insertDoc(task_id, { title, type = 'plan', url, author }, createdAt = Date.now()) {
    if (!task_id || !title || !url || !author) throw new HttpError(400, 'Нужен task_id, title, url и author документа');
    const rows = await rpc('ts_insert_doc', {
      p_task_id: task_id,
      p_title: title,
      p_type: type,
      p_url: url,
      p_author: author,
      p_created_at: createdAt,
    });
    return Array.isArray(rows) && rows[0] ? rows[0] : { task_id, title, type, url, author, createdAt };
  }

  async function insertArtifact(task_id, { file_id, name, mime, sha256, size, author }, uploadedAt = Date.now()) {
    if (!task_id || !file_id || !name || !author)
      throw new HttpError(400, 'Нужен task_id, file_id, name и author артефакта');
    const rows = await rpc('ts_insert_artifact', {
      p_task_id: task_id,
      p_file_id: file_id,
      p_name: name,
      p_mime: mime ?? null,
      p_sha256: sha256 ?? null,
      p_size: size ?? null,
      p_uploaded_at: uploadedAt,
      p_author: author,
    });
    return Array.isArray(rows) && rows[0]
      ? rows[0]
      : { task_id, file_id, name, mime, sha256, size, uploadedAt, author };
  }

  // -------- идемпотентность --------

  async function idempotencyGet(key) {
    const rows = await getTable('ts_idempotency', { key: `eq.${key}`, select: '*' });
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const r = rows[0];
    return {
      key: r.key,
      operation: r.operation,
      task_id: r.task_id,
      result: JSON.parse(r.result),
      createdAt: r.created_at,
      expiresAt: r.expires_at,
    };
  }

  async function idempotencyPut(key, { operation, task_id, result, createdAt, expiresAt }) {
    await rpc('ts_idempotency_put', {
      p_key: key,
      p_operation: operation,
      p_task_id: task_id,
      p_result: JSON.stringify(result),
      p_created_at: createdAt,
      p_expires_at: expiresAt,
    });
    return idempotencyGet(key);
  }

  // -------- claim / аренда --------

  async function claim(
    id,
    { claimId, claimHolder, claimTtl, claimExpiresAt, state = 'claimed', executor, queuedAt },
    nowMs = Date.now(),
  ) {
    const current = await getTask(id);
    if (!current) throw new HttpError(404, 'Задача не найдена');
    const rows = await rpc('ts_claim', {
      p_id: id,
      p_claim_id: claimId,
      p_claim_holder: claimHolder,
      p_claim_ttl: claimTtl,
      p_claim_expires_at: claimExpiresAt,
      p_state: state,
      p_executor: executor,
      p_queued_at: queuedAt,
      p_now: nowMs,
      p_expected_rev: current.rev,
    });
    if (!Array.isArray(rows) || rows.length === 0) throw new HttpError(409, 'REVISION_CONFLICT при claim');
    return taskRowToTask(rows[0]);
  }

  async function expireStaleClaims(nowMs = Date.now()) {
    const rows = await rpc('ts_expire_stale_claims', { p_now: nowMs });
    return Array.isArray(rows) ? rows : [];
  }

  async function resetClaimsOnStart(nowMs = Date.now()) {
    const res = await rpc('ts_reset_claims_on_start', { p_now: nowMs });
    return Number(res ?? 0);
  }

  async function clearClaimFields(id, state, nowMs, rev, { doneAt = null, result = null } = {}) {
    const current = await getTask(id);
    if (!current) throw new HttpError(404, 'Задача не найдена');
    if (Number(current.rev) !== Number(rev))
      throw new HttpError(409, 'REVISION_CONFLICT: задача изменилась, прочтите актуальную ревизию');
    const rows = await rpc('ts_clear_claim_fields', {
      p_id: id,
      p_state: state,
      p_now: nowMs,
      p_rev: rev,
      p_done_at: doneAt,
      p_result: result ?? null,
    });
    if (!Array.isArray(rows) || rows.length === 0) throw new HttpError(409, 'REVISION_CONFLICT: задача изменилась');
    return taskRowToTask(rows[0]);
  }

  // -------- статистика / бэкап / закрытие --------

  /** Проверка графа и перестановка выполняются в одной транзакции Postgres. */
  async function prepareDependencies(targetId, { executor, projects, expectedRev, idempotencyKey } = {}) {
    try {
      return await rpc('ts_prepare_dependencies', {
        p_id: targetId,
        p_executor: executor ?? null,
        p_projects: projects ?? null,
        p_expected_rev: expectedRev ?? null,
        p_idempotency_key: idempotencyKey ?? null,
        p_now: Date.now(),
      });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, 'Хранилище задач недоступно', 'SOURCE_UNAVAILABLE');
    }
  }

  async function stats() {
    // Считать через content-range ответа на запрос count=exact.
    const res = await fetch(`${rest}/ts_tasks?select=id`, {
      headers: { ...headers, Prefer: 'count=exact' },
    });
    const contentRange = res.headers.get('content-range') ?? '';
    const m = /\/(\d+)$/.exec(contentRange);
    const tasks = m ? Number(m[1]) : 0;
    return { tasks };
  }

  async function backup(destDir) {
    // Supabase: экспорт через pg_dump не доступен через REST.
    // backup реализуется как выгрузка всех ts_* таблиц в JSON файлы.
    destDir = destDir || './task-backup-supabase';
    fs.mkdirSync(destDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:-]/g, '').slice(0, 15);
    const files = {};
    for (const table of ['ts_tasks', 'ts_notes', 'ts_docs', 'ts_artifacts', 'ts_idempotency', 'ts_meta']) {
      const rows = await getTable(table, { select: '*' });
      const file = path.join(destDir, `task-${table}-${stamp}.json`);
      fs.writeFileSync(file, JSON.stringify(rows, null, 1));
      files[table] = { file, rows: Array.isArray(rows) ? rows.length : 0 };
    }
    return { files, at: new Date().toISOString() };
  }

  function close() {
    // Supabase через fetch — соединений нет, закрывать нечего.
  }

  return {
    db: null,
    tx,
    getTask,
    listTasks,
    insertTask,
    updateTask,
    insertNote,
    listNotes,
    insertDoc,
    insertArtifact,
    idempotencyGet,
    idempotencyPut,
    claim,
    expireStaleClaims,
    resetClaimsOnStart,
    clearClaimFields,
    prepareDependencies,
    stats,
    backup,
    close,
  };
}
