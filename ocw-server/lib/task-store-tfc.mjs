/**
 * TaskService v1 — внешний адаптер TFC dev tracker (external/tfc).
 * Данные читаются и пишутся через HTTP API pack-server (маршруты /dev/tasks, /dev/tasks/:id/...).
 * Интерфейс openTaskStore() идентичен task-store.mjs / task-store-supabase.mjs:
 *   db: null, tx, getTask, listTasks, insertTask, updateTask, insertNote, listNotes,
 *   insertDoc, insertArtifact, idempotencyGet, idempotencyPut, claim,
 *   expireStaleClaims, resetClaimsOnStart, clearClaimFields, stats, backup, close
 *
 * Обычные операции идут через pack-server API с service-ключом OCW (OCW_PACK_TOKEN).
 * Claim/heartbeat/release — атомарные операции на стороне pack-server (локальный lock в адаптере не используется).
 * TaskRef для tfc: tfc:workspace/project:externalId, где externalId — числовой id dev-задачи pack-server.
 * Mapping TaskRef ↔ devId/URL ведёт адаптером; worker core не знает о devId.
 *
 * node:*. Без npm-зависимостей. 'type':'module'. JSDoc на русском.
 */
import { tfcArtifactContent } from './task-artifact-tfc.mjs';
import { verifyAuthorityResponse, verifyClosureReceiptStructure } from './task-authority-response.mjs';
import { admissionHeaders, pairedHeaders, queueHeaders, authorityHeaders } from './admission-http.mjs';
import { HttpError } from './util.mjs';

/** Состояния TFC dev tracker → состояния TaskService v1 (lossless, обратная маппинг при записи). */
const TFC_TO_TASK_STATE = {
  backlog: 'open',
  todo: 'open',
  queued: 'queued',
  doing: 'in-progress',
  review: 'review',
  done: 'finished',
  dropped: 'dropped',
};
const TASK_TO_TFC_STATE = {
  open: 'todo',
  queued: 'queued',
  claimed: 'doing',
  'in-progress': 'doing',
  finished: 'done',
  released: 'todo',
  dropped: 'dropped',
};

/** Окно идемпотентности: 24 часа. */
const _IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/** Разобрать TaskRef tfc:workspace/project:externalId в компоненты. */
function parseTaskRef(id) {
  const parts = String(id).split(':');
  if (parts.length < 3 || parts[0] !== 'tfc') return null;
  const [wsp, prj] = (parts[1] ?? '').split('/');
  return { adapter: parts[0], workspace: wsp, project: prj, externalId: parts.slice(2).join(':') };
}

/** ID задачи TFC dev tracker (внешний числовой id) из внешней ссылки. */
function parseExternalId(externalId) {
  if (!externalId) return null;
  const m = String(externalId).match(/^#?(\d+)$/);
  if (m) return Number(m[1]);
  // URL задачи — хранится как есть, числового id нет
  return null;
}

/** Сборка объекта Task из строки dev-задачи pack-server. */
function taskFromTfcRow(r, workspace, project) {
  if (!r) return null;
  const externalId = String(r.id);
  const extNum = parseExternalId(externalId);
  return {
    id: `tfc:${workspace}/${project}:${externalId}`,
    title: r.title ?? '',
    body: r.body ?? '',
    kind: r.kind ?? 'feature',
    area: r.area ?? null,
    priority: Number(r.priority ?? 1),
    // The adapter project in TaskRef is a source namespace, not a repository route.
    project: r.project ?? null,
    ...(typeof r.blockedReason === 'string' && r.blockedReason ? { blockedReason: r.blockedReason } : {}),
    executor: r.assignee ?? null,
    state: TFC_TO_TASK_STATE[r.status] ?? 'open',
    rev: Number(r.rev ?? 1),
    claimId: r.claimId ?? null,
    claimHolder: r.claimId ? r.assignee : null,
    claimTtl: r.claimTtl ?? null,
    claimExpiresAt: r.claimExpiresAt ?? null,
    queuedAt: r.queuedAt ?? null,
    createdAt: r.createdAt ?? null,
    updatedAt: r.updatedAt ?? null,
    doneAt: r.doneAt ?? null,
    result: null,
    author: r.author ?? null,
    dependsOn: [], // зависимости через blocks links pack-server (не в задаче)
    checklist: [],
    docs: [],
    artifacts: [],
    // Поля только для адаптера (не в TaskService интерфейсе, но доступны клиенту через расширение)
    _externalId: externalId,
    _externalDevId: extNum,
    _externalStatus: r.status ?? null,
    _externalUrl: r.url ?? null,
    workerMayTake: r.workerMayTake ?? true,
    _workerMayTake: r.workerMayTake ?? true,
    queueGeneration: r.queueGeneration ?? null,
    _queueGeneration: r.queueGeneration ?? null,
  };
}

export function openTaskStoreTfc(config = {}) {
  const { packBase, packToken, workspace = 'pack', project = 'pack' } = config;
  if (!packBase) throw new Error('openTaskStoreTfc: нужен packBase (OCW_PACK_BASE)');
  if (!packToken) throw new Error('openTaskStoreTfc: нужен packToken (OCW_PACK_TOKEN)');

  const base = packBase.replace(/\/$/, '');
  const queue = queueHeaders(config.queueTokenFile, base, packToken);
  const admission = admissionHeaders(config.admissionTokenFile, base, packToken);
  const paired = pairedHeaders(config.pairedTokenFile, base, packToken);
  if (paired && !admission) throw Error('Для парного контроллера нужен отдельный канал допуска');
  const authority = authorityHeaders(config.authorityTokenFile, base, packToken);
  if (paired && !authority) throw Error('Для парного контроллера нужен канал квитанций');
  const authHeaders = { Authorization: `Bearer ${packToken}`, 'Content-Type': 'application/json' };

  /** HTTP-запрос к pack-server. Бросает SOURCE_UNAVAILABLE (503) при недоступности/сетевой ошибке. */
  async function tfcRequest(
    path,
    { method = 'GET', body, headers = {}, responseLimit } = {},
    credentials = authHeaders,
  ) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(`${base}${path}`, {
        method,
        redirect: 'error',
        headers: { ...credentials, ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      let text;
      if (responseLimit) {
        const chunks = [];
        let total = 0;
        for await (const part of res.body ?? []) {
          total += part.length;
          if (total > responseLimit) {
            controller.abort();
            throw new HttpError(409, 'Слишком большой ответ квитанции');
          }
          chunks.push(part);
        }
        text = Buffer.concat(chunks).toString('utf8');
      } else text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      if (!res.ok) {
        const code = (data && data.error) || `HTTP ${res.status}`;
        const extra = res.status >= 500 ? 'SOURCE_UNAVAILABLE' : undefined;
        throw new HttpError(res.status >= 500 ? 503 : res.status, `TFC adapter: ${code}`, extra);
      }
      return data;
    } catch (e) {
      clearTimeout(timeout);
      if (e instanceof HttpError) throw e;
      if (e.name === 'AbortError')
        throw new HttpError(503, 'TFC adapter: pack-server недостижим (таймаут)', 'SOURCE_UNAVAILABLE');
      throw new HttpError(503, `TFC adapter: pack-server недоступен — ${e.message}`, 'SOURCE_UNAVAILABLE');
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Map packing-checklist в TaskService checklist. */
  function tfcChecksToChecklist(checks) {
    if (!checks || !Array.isArray(checks)) return [];
    return checks.map((c, i) => ({
      id: c.id ?? String(i),
      text: c.text ?? '',
      done: !!c.done,
      order: c.order ?? i,
    }));
  }

  // -------- чтение --------

  async function getTask(id) {
    // id — TaskRef tfc:workspace/project:externalId
    const ref = parseTaskRef(id);
    if (!ref) return null;
    const numeric = parseExternalId(ref.externalId);
    if (!Number.isSafeInteger(numeric) || numeric < 1 || id !== `tfc:${workspace}/${project}:${numeric}`) return null;
    const full = await tfcRequest('/dev/tasks/' + numeric);
    const row = full?.task;
    if (!row) return null;
    if (row.id !== numeric) throw new HttpError(409, 'Ответ не соответствует адресу задачи');
    const task = taskFromTfcRow(row, workspace, project);
    // подтягиваем чек-лист/документы/артефакты из полного ответа, если pack-server отдаёт

    if (full) {
      task.checklist = tfcChecksToChecklist(row.checklist);
      if (full.docs !== undefined)
        task.docs = full.docs.map((d) => ({
          title: d.title,
          type: d.type ?? 'plan',
          url: d.url ?? d.id,
          author: d.author ?? null,
          createdAt: d.createdAt ?? null,
        }));
      if (full.files !== undefined)
        task.artifacts = full.files.map((f) => ({
          file_id: f.id ?? f.sha256,
          name: f.name,
          mime: f.mime ?? (config.transferArtifacts ? f.type : null) ?? null,
          sha256: f.sha256 ?? null,
          size: f.size ?? null,
          uploadedAt: f.createdAt ?? null,
          author: f.author ?? null,
        }));
    }
    return task;
  }

  async function listTasks({ state, project: prj, executor, sort = 'updated_at', limit, offset } = {}) {
    const data = await tfcRequest(
      '/dev/tasks?' +
        new URLSearchParams(
          sort === 'queued_at' && state === 'queued' ? { status: 'queued', order: 'queue' } : { order: 'id' },
        ).toString(),
    );
    const rows = Array.isArray(data && data.tasks) ? data.tasks : [];
    let list = rows.map((r) => {
      const task = taskFromTfcRow(r, workspace, project);
      // Pack already returns authoritative current checklist data in this row.
      // A signed queued origin pins the same projection as GET /tasks/:ref;
      // losing it here makes correct engineering admission fail closed.
      if (state === 'queued' && task.state === 'queued') task.checklist = tfcChecksToChecklist(r.checklist);
      return task;
    });
    if (state !== undefined) list = list.filter((t) => t.state === state);
    if (prj !== undefined) list = list.filter((t) => t.project === prj);
    if (executor !== undefined) list = list.filter((t) => t.executor === executor);
    const orderMap = {
      updated_at: (a, b) => b.updatedAt - a.updatedAt,
      created_at: (a, b) => b.createdAt - a.createdAt,
      queued_at: (a, b) =>
        (a.queuedAt ?? Number.MAX_SAFE_INTEGER) - (b.queuedAt ?? Number.MAX_SAFE_INTEGER) ||
        a._externalDevId - b._externalDevId,
      priority: (a, b) => b.priority - a.priority || b.updatedAt - a.updatedAt,
    };
    const cmp = orderMap[sort] ?? orderMap.updated_at;
    list.sort(cmp);
    if (offset !== undefined) list = list.slice(Math.trunc(offset));
    if (limit !== undefined) list = list.slice(0, Math.trunc(limit));
    return list;
  }

  // -------- транзакция (pack-server — HTTP, нет сквозной JS-транзакции; атомарность на стороне источника) --------

  const tx = async (fn) => fn();

  // -------- запись --------

  async function insertTask({
    id,
    title,
    body = '',
    kind = 'feature',
    area,
    priority = 1,
    project: prj,
    executor,
    state = 'open',
    _rev = 1,
    _claimId,
    _claimHolder,
    _claimTtl,
    _claimExpiresAt,
    _queuedAt,
    _createdAt,
    _updatedAt,
    _doneAt,
    _result,
    author,
    _dependsOn = [],
    _checklist = [],
    _docs = [],
    _artifacts = [],
  }) {
    if (!id || !title || !author) throw new HttpError(400, 'Нужен id, title и author задачи');

    const status = TASK_TO_TFC_STATE[state] ?? 'todo';
    const payload = {
      title,
      body: String(body ?? ''),
      kind,
      area: area ?? null,
      priority,
      status,
      assignee: executor ?? null,
      branch: null,
      project: prj ?? project ?? null,
      by: author,
      workerMayTake: true,
    };
    if (checklist && checklist.length) payload.checklist = checklist;

    const data = await tfcRequest('/dev/tasks', { method: 'POST', body: payload });
    const created = data && data.task ? data.task : null;
    if (!created) throw new HttpError(503, 'TFC adapter: create не вернул задачу', 'SOURCE_UNAVAILABLE');
    // Pack-server сам присваивает внешний числовой id dev-задачи. TaskRef строится из него,
    // а не от клиентского id (клиент не знает externalId заранее).
    const row = taskFromTfcRow(created, workspace, project);
    return row;
  }

  async function updateTask(id, changes, expectedRev, _nowMs = Date.now()) {
    const current = await getTask(id);
    if (!current) throw new HttpError(404, 'Задача не найдена');
    if (Number(current.rev) !== Number(expectedRev))
      throw new HttpError(409, 'REVISION_CONFLICT: задача изменилась, прочтите актуальную ревизию');

    const ref = parseTaskRef(id);
    if (!ref) throw new HttpError(404, 'Задача не найдена');
    const externalId = ref.externalId;

    const payload = {};
    if (changes.title !== undefined) payload.title = String(changes.title);
    if (changes.body !== undefined) payload.body = String(changes.body);
    if (changes.kind !== undefined) payload.kind = String(changes.kind);
    if (changes.area !== undefined) payload.area = String(changes.area);
    if (changes.priority !== undefined) payload.priority = changes.priority;
    if (changes.project !== undefined) payload.project = String(changes.project);
    if (changes.executor !== undefined) payload.assignee = String(changes.executor);
    if (changes.state !== undefined) payload.status = TASK_TO_TFC_STATE[changes.state] ?? changes.state;
    if (changes.checklist !== undefined) payload.checklist = changes.checklist;
    payload.baseRev = current.rev;
    payload.by = current.author;

    const data = await tfcRequest(`/dev/tasks/${encodeURIComponent(externalId)}`, {
      method: 'PATCH',
      body: payload,
    });
    const updated = data && data.task ? data.task : null;
    if (!updated) throw new HttpError(409, 'REVISION_CONFLICT: задача изменилась', 'REVISION_CONFLICT');
    return taskFromTfcRow(updated, ref.workspace ?? workspace, ref.project ?? project);
  }

  async function insertNote(task_id, { kind = 'note', author, text }, createdAt = Date.now()) {
    if (!task_id || !text) throw new HttpError(400, 'Нужен task_id и text заметки');
    const parts = String(task_id).split(':');
    const externalId = parts.slice(2).join(':');
    const data = await tfcRequest(`/dev/tasks/${encodeURIComponent(externalId)}/notes`, {
      method: 'POST',
      body: { text, author: author ?? null, kind, created_at: createdAt },
    });
    const note = data && data.note ? data.note : null;
    return note
      ? { id: note.id, task_id, kind: note.kind, author: note.author, text: note.text, createdAt: note.created_at }
      : { id: null, task_id, kind, author, text, createdAt };
  }

  async function listNotes(task_id) {
    const parts = String(task_id).split(':');
    const externalId = parts.slice(2).join(':');
    const data = await tfcRequest(`/dev/tasks/${encodeURIComponent(externalId)}`);
    const notes = data?.notes ?? [];
    return notes.map((n) => ({
      id: n.id,
      task_id,
      kind: n.kind,
      author: n.author,
      text: n.text,
      createdAt: n.createdAt,
    }));
  }

  async function insertDoc(task_id, { title, type = 'plan', url, author }, createdAt = Date.now()) {
    if (!task_id || !title || !url || !author) throw new HttpError(400, 'Нужен task_id, title, url и author документа');
    const parts = String(task_id).split(':');
    const externalId = parts.slice(2).join(':');
    const data = await tfcRequest(`/dev/tasks/${encodeURIComponent(externalId)}/docs`, {
      method: 'POST',
      body: { title, type, url, author, created_at: createdAt },
    });
    const doc = data && data.doc ? data.doc : null;
    return doc
      ? { task_id, title: doc.title, type: doc.type, url: doc.url, author: doc.author, createdAt: doc.created_at }
      : { task_id, title, type, url, author, createdAt };
  }

  async function insertArtifact(task_id, { file_id, name, mime, sha256, size, author }, uploadedAt = Date.now()) {
    if (!task_id || !file_id || !name || !author)
      throw new HttpError(400, 'Нужен task_id, file_id, name и author артефакта');
    const parts = String(task_id).split(':');
    const externalId = parts.slice(2).join(':');
    const data = await tfcRequest(`/dev/tasks/${encodeURIComponent(externalId)}/files`, {
      method: 'POST',
      body: {
        file_id,
        name,
        mime: mime ?? null,
        sha256: sha256 ?? null,
        size: size ?? null,
        author,
        uploaded_at: uploadedAt,
      },
    });
    const art = data && data.file ? data.file : null;
    return art
      ? {
          task_id,
          file_id: art.file_id,
          name: art.name,
          mime: art.mime,
          sha256: art.sha256,
          size: art.size,
          uploadedAt: art.uploaded_at,
          author: art.author,
        }
      : { task_id, file_id, name, mime: mime ?? null, sha256: sha256 ?? null, size: size ?? null, uploadedAt, author };
  }

  // -------- идемпотентность --------

  async function idempotencyGet(key) {
    try {
      const data = await tfcRequest(`/dev/idempotency/${encodeURIComponent(String(key))}`);
      if (!data || !data.record) return null;
      const r = data.record;
      return {
        key: r.key,
        operation: r.operation,
        task_id: r.task_id,
        result: JSON.parse(r.result ?? 'null'),
        createdAt: r.created_at,
        expiresAt: r.expires_at,
      };
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  async function idempotencyPut(key, { operation, task_id, result, createdAt, expiresAt }) {
    await tfcRequest(`/dev/idempotency/${encodeURIComponent(String(key))}`, {
      method: 'POST',
      body: { key, operation, task_id, result: JSON.stringify(result), created_at: createdAt, expires_at: expiresAt },
    });
    return idempotencyGet(key);
  }

  // -------- claim / аренда (атомарно на стороне pack-server) --------

  async function claim(
    id,
    { claimId, _claimHolder, claimTtl, _claimExpiresAt, _state, _executor, _queuedAt },
    _nowMs = Date.now(),
  ) {
    const current = await getTask(id);
    if (!current) throw new HttpError(404, 'Задача не найдена');
    const ref = parseTaskRef(id);
    if (!ref) throw new HttpError(404, 'Задача не найдена');
    const externalId = ref.externalId;
    const newClaimId = claimId || Math.random().toString(36).slice(2) + Date.now().toString(36);
    const ttlMs = claimTtl !== undefined ? Number(claimTtl) : 600000;
    const data = await tfcRequest(`/dev/tasks/${encodeURIComponent(externalId)}/claim`, {
      method: 'POST',
      body: {
        claimId: newClaimId,
        claimTtl: ttlMs,
        baseRev: current.rev,
        by: current.author,
      },
    });
    const updated = data && data.task ? data.task : null;
    if (!updated) throw new HttpError(409, 'REVISION_CONFLICT при claim', 'REVISION_CONFLICT');
    return taskFromTfcRow(updated, ref.workspace ?? workspace, ref.project ?? project);
  }

  async function expireStaleClaims(nowMs = Date.now()) {
    // pack-server сбрасывает истёкшие аренды lazy при чтении; адаптер возвращает пустой список
    // (фактическая истечение — на стороне источника). Если pack-server предоставляет endpoint — вызываем его.
    try {
      const data = await tfcRequest('/dev/claims/expire', { method: 'POST', body: { now: nowMs } });
      return Array.isArray(data && data.claims) ? data.claims : [];
    } catch (e) {
      if (e.status === 404) return [];
      throw e;
    }
  }

  // У внешнего трекера собственный жизненный цикл и другие исполнители.
  async function resetClaimsOnStart() {
    return 0;
  }

  async function clearClaimFields(id, state, nowMs, rev, { doneAt = null, result = null } = {}) {
    const current = await getTask(id);
    if (!current) throw new HttpError(404, 'Задача не найдена');
    if (Number(current.rev) !== Number(rev))
      throw new HttpError(409, 'REVISION_CONFLICT: задача изменилась, прочтите актуальную ревизию');
    const ref = parseTaskRef(id);
    if (!ref) throw new HttpError(404, 'Задача не найдена');
    const externalId = ref.externalId;
    const by = current.author;
    if (state === 'finished') {
      // pack-server finish требует обязательное поле report (текст отчёта).
      const report = typeof result === 'string' ? result : JSON.stringify(result ?? null);
      const data = await tfcRequest(`/dev/tasks/${encodeURIComponent(externalId)}/finish`, {
        method: 'POST',
        body: { report, status: 'done', by, baseRev: rev },
      });
      const updated = data && data.task ? data.task : null;
      if (!updated) throw new HttpError(409, 'REVISION_CONFLICT: задача изменилась', 'REVISION_CONFLICT');
      return taskFromTfcRow(updated, ref.workspace ?? workspace, ref.project ?? project);
    }
    // release — освобождение из claim.
    const data = await tfcRequest(`/dev/tasks/${encodeURIComponent(externalId)}/release`, {
      method: 'POST',
      body: { state, now: nowMs, rev, doneAt, result, baseRev: rev, by },
    });
    const updated = data && data.task ? data.task : null;
    if (!updated) throw new HttpError(409, 'REVISION_CONFLICT: задача изменилась', 'REVISION_CONFLICT');
    return taskFromTfcRow(updated, ref.workspace ?? workspace, ref.project ?? project);
  }

  // -------- prepareDependencies (doc:135) — атомарная подготовка цепочки зависимостей --------

  async function prepareDependencies(targetId, { executor, projects, expectedRev, idempotencyKey }) {
    const ref = parseTaskRef(targetId);
    if (!ref) throw new HttpError(404, 'Задача не найдена');
    const externalId = ref.externalId;
    const body = {
      executor: executor ?? null,
      projects: projects ?? null,
      expectedRev: expectedRev !== undefined ? Number(expectedRev) : undefined,
      idempotencyKey: idempotencyKey ?? null,
      by: 'ocw-server',
    };
    const data = await tfcRequest(`/dev/tasks/${encodeURIComponent(externalId)}/prepare`, {
      method: 'POST',
      body,
    });
    return data;
  }

  // -------- статистика / бэкап / закрытие --------

  async function stats() {
    const data = await tfcRequest('/dev/tasks?limit=1');
    const count =
      data && data.count !== undefined ? data.count : Array.isArray(data && data.tasks) ? data.tasks.length : 0;
    return { tasks: Number(count ?? 0) };
  }

  async function backup(destDir) {
    // TFC adapter: бэкап — экспорт всех задач pack-server в JSON.
    destDir = destDir || './task-backup-tfc';
    const fs = await import('node:fs');
    const path = await import('node:path');
    fs.mkdirSync(destDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:-]/g, '').slice(0, 15);
    const data = await tfcRequest('/dev/tasks?limit=10000');
    const rows = Array.isArray(data && data.tasks) ? data.tasks : [];
    const file = path.join(destDir, `task-tfc-tasks-${stamp}.json`);
    fs.writeFileSync(file, JSON.stringify(rows, null, 1));
    return { file, size: fs.statSync(file).size, at: new Date().toISOString() };
  }

  function admitted(id, action, body) {
    if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(409, 'Неверный номер задачи');
    const prefix = admission ? '/task-admission/v1' : '/dev';
    return tfcRequest(prefix + '/tasks/' + id + '/' + action, { method: 'POST', body }, admission ?? authHeaders);
  }
  function close() {
    // HTTP — соединений нет, закрывать нечего.
  }

  return {
    pairedController: Boolean(paired),
    ...(authority && {
      authorityReadKinds: Object.freeze(['consumed', 'stopped', 'terminal', 'unused', 'never-admitted']),
      async readAuthority(ref, kind, request, completionId) {
        if (!['consumed', 'stopped', 'terminal', 'unused', 'never-admitted'].includes(kind))
          throw new HttpError(422, 'Вид квитанции не поддерживается');
        const n = parseExternalId(parseTaskRef(ref)?.externalId);
        if (!Number.isSafeInteger(n) || n < 1 || ref !== `tfc:${workspace}/${project}:${n}`)
          throw new HttpError(409, 'Неверный адрес задачи');
        const closure = kind !== 'consumed';
        const result = await tfcRequest(
          `/task-authority/v1/tasks/${n}/verified-${closure ? 'closure' : 'consume'}-receipt`,
          {
            method: 'POST',
            body: closure ? { schema: 1, kind, request, completionId } : { schema: 1, request },
            responseLimit: 32768,
          },
          authority,
        );
        const common = [
          'schema',
          'kind',
          'taskId',
          'verifiedRequest',
          'stateVersion',
          'controllerSpkiDerBase64',
          'controllerSpkiSha256',
        ];
        verifyAuthorityResponse(result, {
          keys: [
            ...common,
            ...(closure
              ? ['startReceipt', 'completionId', 'closureProofSha256', 'terminalReceipt', 'closureReceiptSha256']
              : ['canonicalProofSha256', 'canonicalReceiptSha256', 'verifiedReceiptSha256']),
          ],
          hashField: closure ? 'closureReceiptSha256' : 'verifiedReceiptSha256',
          hashes: closure ? ['closureProofSha256'] : ['canonicalProofSha256', 'canonicalReceiptSha256'],
          taskId: n,
          kind,
          request,
        });
        const normalized = {
          schema: 1,
          protocol: 'task-authority/v1',
          kind,
          taskRef: ref,
          taskId: result.taskId,
          verifiedRequest: result.verifiedRequest,
          stateVersion: result.stateVersion,
          controllerSpkiDerBase64: result.controllerSpkiDerBase64,
          controllerSpkiSha256: result.controllerSpkiSha256,
        };
        if (closure) {
          verifyClosureReceiptStructure(result, { taskId: n, completionId, request });
          return {
            ...normalized,
            completionId,
            closureProofSha256: result.closureProofSha256,
            canonicalClosureReceiptSha256: result.closureReceiptSha256,
          };
        }
        return {
          ...normalized,
          canonicalProofSha256: result.canonicalProofSha256,
          canonicalReceiptSha256: result.canonicalReceiptSha256,
        };
      },
    }),
    async reconcile(op, body) {
      if (
        !paired &&
        [
          'reconciliation-stop-evidence',
          'reconciliation-no-start',
          'reconciliation-report',
          'reconciliation-check-signed',
          'reconciliation-accepted-recovery',
        ].includes(op.action)
      )
        throw new HttpError(403, 'Нужен парный контроллер');
      const prefix = paired ? '/task-paired/v1' : '/dev';
      const credentials = paired ?? authHeaders;
      const responseLimit = paired ? 16384 : undefined;
      if (op.capability)
        return tfcRequest(prefix + '/worker/reconciliation-capability', { responseLimit }, credentials);
      const n = parseExternalId(parseTaskRef(op.ref)?.externalId);
      if (!Number.isSafeInteger(n) || n < 1 || op.ref !== `tfc:${workspace}/${project}:${n}`)
        throw new HttpError(409, 'Неверный адрес задачи');
      return tfcRequest(
        `${prefix}/tasks/${n}/${op.action}${op.suffix}`,
        {
          responseLimit,
          method: op.method,
          ...(op.method === 'POST' && { body }),
        },
        credentials,
      );
    },
    async lookupAdmission(ref, body) {
      const n = parseExternalId(parseTaskRef(ref)?.externalId);
      if (!Number.isSafeInteger(n) || n < 1 || ref !== `tfc:${workspace}/${project}:${n}`)
        throw new HttpError(409, 'Неверный адрес задачи');
      return admitted(n, 'admitted-receipt', body);
    },
    async admit(ref, devId, body) {
      if (ref !== `tfc:${workspace}/${project}:${devId}`) throw new HttpError(409, 'Неверный адрес задачи');
      return admitted(devId, 'start-admitted', body);
    },
    ...(queue && {
      async queueCapabilities(actor) {
        return tfcRequest(
          '/task-queue/v1/capabilities',
          { method: 'POST', body: { actor }, responseLimit: 4096 },
          queue,
        );
      },
      async queueCommand(command) {
        const tasks = command.tasks.map((row) => {
          if (
            !row ||
            Object.keys(row).sort().join(',') !== 'expectedGeneration,expectedRev,id' ||
            typeof row.id !== 'string'
          )
            throw new HttpError(400, 'Неверные поля задачи');
          const id = Number(row.id.split(':').at(-1));
          if (!Number.isSafeInteger(id) || id < 1 || row.id !== `tfc:${workspace}/${project}:${id}`)
            throw new HttpError(400, 'Неверная ссылка задачи');
          return { ...row, id };
        });
        let result;
        try {
          result = await tfcRequest('/task-queue/v1/commands', { method: 'POST', body: { ...command, tasks } }, queue);
        } catch (e) {
          throw new HttpError(
            [400, 403, 404, 409, 422].includes(e.status) ? e.status : 503,
            'Команда не подтверждена источником очереди',
          );
        }
        if (
          !result ||
          !['commandId', 'actor', 'project', 'action'].every((k) => result[k] === command[k]) ||
          typeof result.replayed !== 'boolean' ||
          !Array.isArray(result.tasks) ||
          result.tasks.length !== tasks.length ||
          !result.tasks.every((t, i) => t?.id === tasks[i].id && t.rev === tasks[i].expectedRev + 1)
        )
          throw new HttpError(502, 'Квитанция не соответствует команде');
        return { ...result, tasks: result.tasks.map((t, i) => ({ ...t, id: command.tasks[i].id })) };
      },
    }),
    ...(config.transferArtifacts && { artifactContent: tfcArtifactContent(base, packToken, workspace, project) }),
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
