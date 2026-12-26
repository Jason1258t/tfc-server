/**
 * Задачи разработки (журнал работ агентов и хоста) — SQLite в <DATA_DIR>/dev.db, встроенный node:sqlite.
 * Раньше жили в Firestore (группы «Разработка» и «Фиксы») и съедали бесплатный лимит чтений. План —
 * docs/plans/dev-tracker.md. Таблицы: tasks (задачи), notes (журнал по задаче, только дописывается), docs (планы).
 * Правка задачи и плана — с baseRev: изменилось после чтения — 409. Смена статуса сама пишет запись в журнал.
 * Статус queued — задача в очереди OpenCode Worker: сервер только хранит его, очередь читает сам воркер.
 * Пункты чек-листа — lib/dev-checks.mjs. Названию и описанию baseRev нужен всегда: их можно затереть, а статус,
 * исполнитель и ветка — простые значения, для них он необязателен.
 */
import { readAuthorityConsumeReceipt } from './authority-consume-receipt.mjs';
import { verifiedConsumeReceipt } from './verified-consume-receipt.mjs';
import { openNoStartFence, readNeverAdmitted } from './ordinary-no-start-fence.mjs';
import { readAuthorityClosureReceipt } from './authority-closure-receipt.mjs';
import { admissionPair } from './admission-pair.mjs';
import { admittedStart, requireLaunchExclusion } from './task-admission.mjs';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { openAutonomousEngineeringLifecycle } from './engineering-autonomous-lifecycle.mjs';
import { openPinnedOrdinaryCheck, commitPinnedChecklist } from './ordinary-check-approval.mjs';
import { verifyEngineeringAcceptedRecovery } from './engineering-accepted-recovery.mjs';
import { openOrdinaryEvidence } from './ordinary-evidence-ledger.mjs';
import { openOrdinaryLaunch } from './ordinary-launch.mjs';
import { cancelHeldWorkerTask, openAdminCancellationLedger, upgradeEngineeringCancellationGuard } from './admin-task-cancellation.mjs';
import { openLinks } from './dev-links.mjs';
import { devLogRoutes } from './dev-log.mjs';
import { executeQueueCommand } from './panel-queue.mjs';
import { openDailyReports, inputFields } from './daily-reports.mjs';
import { summarizeDailyReport, describeDailyReport } from './daily-report-contract.mjs';
import { DAILY_REPORT_WRITER } from './daily-report-keys.mjs';
import { HttpError } from './util.mjs';
import { CHECKS_SCHEMA, openChecks, rejectUnknown } from './dev-checks.mjs';
import { openDevFiles } from './dev-files.mjs';
import {
  isExecutorControlAdmin,
  isWorkerKey,
  openWorkerSnapshot,
  relayExecutorControl,
  workerOpencodeUpdate,
} from './dev-worker.mjs';
import { openSessionChannel } from './dev-session.mjs';
import { openAttemptReconciliation } from './attempt-reconciliation.mjs';

// node:sqlite в Node 22 печатает ExperimentalWarning на каждый запуск — глушим только его
const emit = process.emitWarning;
process.emitWarning = (w, ...a) => (String(w).includes('SQLite') ? undefined : emit.call(process, w, ...a));
const { DatabaseSync } = await import('node:sqlite');
process.emitWarning = emit;

export const KINDS = ['feature', 'fix', 'refactor', 'docs', 'infra', 'idea'];
export const AREAS = ['site', 'mcp', 'addon', 'server', 'pack', 'app', 'agents'];
export const STATUSES = ['backlog', 'todo', 'queued', 'doing', 'review', 'done', 'dropped'];
const CLOSED = new Set(['done', 'dropped']);
/** В очередь воркера задача уходит только из этих статусов */
const QUEUEABLE = new Set(['backlog', 'todo', 'queued']);

const SCHEMA = `
pragma journal_mode = wal;
pragma foreign_keys = on;
create table if not exists tasks (
  id integer primary key autoincrement,
  title text not null,
  body text not null default '',
  kind text not null default 'feature',
  area text,
  status text not null default 'todo',
  priority integer not null default 1,
  assignee text,
  branch text,
  project text,
  checklist text not null default '[]',
  author text not null,
  created_at integer not null,
  updated_at integer not null,
  done_at integer,
  queued_at integer,
  queue_generation integer not null default 0,
  rev integer not null default 1,
  legacy text unique,
  report_gaps integer not null default 0
);
create table if not exists task_admissions (
 identity text primary key, task_id integer not null references tasks(id) on delete cascade,
 digest text not null, state_version integer not null
);
create table if not exists worker_start_receipt (
  task_id integer primary key references tasks(id) on delete cascade,
  principal text not null, queue_id text not null, generation integer not null,
  attempt integer not null, identity text not null, project text not null,
  holder text not null, committed_rev integer not null
);
create table if not exists notes (
  id integer primary key autoincrement,
  task_id integer not null references tasks(id) on delete cascade,
  author text not null,
  kind text not null default 'note',
  text text not null,
  created_at integer not null
);
create index if not exists notes_task on notes(task_id, id);
create table if not exists docs (
  id integer primary key autoincrement,
  task_id integer references tasks(id) on delete set null,
  title text not null,
  content text not null default '',
  author text not null,
  created_at integer not null,
  updated_at integer not null,
  rev integer not null default 1,
  legacy text unique
);
create index if not exists docs_task on docs(task_id);
`;

/**
 * Управление воркером (пауза/возобновление): прокси к его API управления. Адрес и порт воркера —
 * WORKER_CONTROL_HOST и WORKER_CONTROL_PORT в окружении сервера сборки; по умолчанию 127.0.0.1:8790
 * (воркер на той же машине).
 * Токен — WORKER_CONTROL_TOKEN в окружении сервера сборки; не задан — 503. Воркер отвечает JSON
 * (worker.status()), его тело и возвращаем как есть.
 */
function workerControl(action) {
  const token = process.env.WORKER_CONTROL_TOKEN;
  if (!token)
    throw new HttpError(503, 'WORKER_CONTROL_TOKEN не задан на сервере сборки — управление воркером недоступно');
  const host = process.env.WORKER_CONTROL_HOST || '127.0.0.1';
  const port = Number(process.env.WORKER_CONTROL_PORT || 8790);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port,
        path: `/${action}`,
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Length': 0 },
        timeout: 10_000,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
          if (data.length > 1_000_000) req.destroy(new Error('ответ воркера слишком большой'));
        });
        res.on('end', () => {
          let out = null;
          try {
            out = data ? JSON.parse(data) : null;
          } catch {
            out = null;
          }
          if (res.statusCode >= 200 && res.statusCode < 300) return resolve(out ?? {});
          reject(new HttpError(502, `Воркер ответил ${res.statusCode}${out?.error ? `: ${out.error}` : ''}`));
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('таймаут ожидания воркера')));
    req.on('error', (e) => reject(new HttpError(502, `Воркер недостижим: ${e.message}`)));
    req.end();
  });
}

const LIMITS = { title: 300, body: 200_000, note: 20_000, doc: 1_000_000 };
const TASK_WRITE = [
  'title',
  'body',
  'kind',
  'area',
  'status',
  'priority',
  'assignee',
  'branch',
  'checklist',
  'note',
  'force',
  'by',
  'workerMayTake',
  'project',
];
const CHECK_HINT = { checklist: 'Пункты правятся через POST /dev/tasks/:id/checks (MCP dev_check).' };
const ACTIVE = new Set(['queued', 'doing', 'review']);

// ---------------------------------------------------------------- проверка полей

const bad = (msg) => new HttpError(400, msg);

function text(v, name, max, { required = false } = {}) {
  if (v === undefined || v === null) {
    if (required) throw bad(`${name} — обязательное поле`);
    return v;
  }
  if (typeof v !== 'string') throw bad(`${name} — строка`);
  const s = name === 'title' ? v.trim() : v;
  if (required && !s) throw bad(`${name} — не пустая строка`);
  if (s.length > max) throw bad(`${name} — не длиннее ${max} символов`);
  return s;
}

function oneOf(v, name, list) {
  if (v === undefined) return undefined;
  if (!list.includes(v)) throw bad(`${name} — одно из: ${list.join(', ')}`);
  return v;
}

/**
 * Область задачи — короткий ярлык. AREAS — только подсказки для сайта и MCP: проектов стало больше, чем
 * помещается в список, поэтому новая область не отвергается.
 */
function areaName(v) {
  if (v === undefined) return undefined;
  if (v === null || v === '-' || (typeof v === 'string' && !v.trim())) return null;
  if (typeof v !== 'string') throw bad('area — строка');
  const s = v.replace(/\s+/g, ' ').trim();
  if (s.length > 40) throw bad('area — не длиннее 40 символов');
  return s;
}

/** Ник, ветка, исполнитель: "" и null — снять */
function short(v, name, max = 80) {
  if (v === undefined) return undefined;
  if (v === null || v === '' || v === '-') return null;
  if (typeof v !== 'string' || v.length > max) throw bad(`${name} — строка до ${max} символов`);
  return v.trim();
}

function priority(v) {
  if (v === undefined) return undefined;
  if (!Number.isInteger(v) || v < 0 || v > 3) throw bad('priority — целое 0…3');
  return v;
}

function intId(s, what) {
  const n = Number(s);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(404, `Нет такой ${what}`);
  return n;
}

// ---------------------------------------------------------------- строки → объекты

const taskOut = (r, list) =>
  r && {
    id: r.id,
    title: r.title,
    body: r.body,
    kind: r.kind,
    area: r.area,
    status: r.status,
    priority: r.priority,
    assignee: r.assignee,
    branch: r.branch,
    ...list,
    author: r.author,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    doneAt: r.done_at,
    queuedAt: r.queued_at,
    queueGeneration: r.queue_generation,
    rev: r.rev,
    ...(r.claim_id && { claimId: r.claim_id }),
    ...(r.claim_ttl !== undefined && { claimTtl: r.claim_ttl }),
    ...(r.claim_expires_at !== undefined && { claimExpiresAt: r.claim_expires_at }),
    ...(r.project && { project: r.project }),
    ...(r.legacy && { legacy: r.legacy }),
    ...(r.report_gaps && { reportGaps: true }),
    ...(r.worker_may_take !== undefined && { workerMayTake: r.worker_may_take === 1 }),
    ...(r.notes !== undefined && { notes: r.notes, docs: r.docs, lastNoteAt: r.last_note }),
  };
const noteOut = (r) => ({
  id: r.id,
  task: r.task_id,
  author: r.author,
  kind: r.kind,
  text: r.text,
  createdAt: r.created_at,
});
const docOut = (r, full) =>
  r && {
    id: r.id,
    task: r.task_id,
    title: r.title,
    ...(full ? { content: r.content } : { size: r.size }),
    author: r.author,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    rev: r.rev,
  };

// ---------------------------------------------------------------- база

export function openDev(
  dataDir,
  {
    backupDays = 14,
    legacy,
    admissionPrincipal,
    authorityReceiptPrincipal,
    attestAdmissionPair,
    verifyAdmissionExclusion: exclusionSource,
    // Internal paired-rollout seam, intentionally not configured in server.mjs.
    verifyReconciliationAuthority,
    ordinaryLaunchControl = false,
    ordinaryEvidenceKeys,
    ordinaryCheckPolicy,
    ordinaryNoStartRequest,
    protectedTaskIds = [],
    authorizeReconciliationController,
    authorizeReconciliationControl,
    scopedReconciliation,
    /** Ник агента очереди OpenCode Worker: в queued задача принадлежит ему */
    workerNick = 'OpenCode',
    files: fileLimits = {
      maxFile: 50 * 1024 ** 2,
      maxTotal: 5 * 1024 ** 3,
      minFree: 1024 ** 3,
    },
  } = {},
) {
  fs.mkdirSync(dataDir, { recursive: true });
  const isWorker = (nick) => nick?.toLowerCase() === workerNick.toLowerCase();
  const db = new DatabaseSync(path.join(dataDir, 'dev.db'));
  db.exec(SCHEMA);
  db.exec(CHECKS_SCHEMA);
  // Порядок очереди воркера — время постановки в queued; колонка добавляется старым базам
  if (
    !db
      .prepare('pragma table_info(tasks)')
      .all()
      .some((c) => c.name === 'queued_at')
  )
    db.exec('alter table tasks add column queued_at integer');
  // NULL-штампы (базы до колонки, восстановленные бэкапы) в конец очереди не сортировать — заполняем
  db.prepare(`update tasks set queued_at = updated_at where status = 'queued' and queued_at is null`).run();
  // Идентификатор постановки в очередь: не меняется при пересортировке (queued_at), растёт с каждой новой постановкой
  if (
    !db
      .prepare('pragma table_info(tasks)')
      .all()
      .some((c) => c.name === 'queue_generation')
  )
    db.exec('alter table tasks add column queue_generation integer not null default 0');
  // Отчёт с неисполненным остатком — жёлтый бейджик на карточке задачи
  if (
    !db
      .prepare('pragma table_info(tasks)')
      .all()
      .some((c) => c.name === 'report_gaps')
  )
    db.exec('alter table tasks add column report_gaps integer not null default 0');
  // Проект задачи — к какому репозиторию она относится (опционально, имя проекта из конфига воркера)
  if (
    !db
      .prepare('pragma table_info(tasks)')
      .all()
      .some((c) => c.name === 'project')
  )
    db.exec('alter table tasks add column project text');
  // Может ли воркер взять задачу в работу: по умолчанию true; задачу с false в очередь не ставит и не берёт
  if (
    !db
      .prepare('pragma table_info(tasks)')
      .all()
      .some((c) => c.name === 'worker_may_take')
  )
    db.exec('alter table tasks add column worker_may_take integer not null default 1');
  // claim/lease поля для атомарного claim/heartbeat/release (TaskService v1, адаптер external/tfc)
  if (
    !db
      .prepare('pragma table_info(tasks)')
      .all()
      .some((c) => c.name === 'claim_id')
  )
    db.exec('alter table tasks add column claim_id text');
  if (
    !db
      .prepare('pragma table_info(tasks)')
      .all()
      .some((c) => c.name === 'claim_ttl')
  )
    db.exec('alter table tasks add column claim_ttl integer');
  if (
    !db
      .prepare('pragma table_info(tasks)')
      .all()
      .some((c) => c.name === 'claim_expires_at')
  )
    db.exec('alter table tasks add column claim_expires_at integer');

  const q = {
    list: db.prepare(`
      select t.*, (select count(*) from notes n where n.task_id = t.id) notes,
        (select count(*) from docs d where d.task_id = t.id) docs,
        (select max(created_at) from notes n where n.task_id = t.id) last_note
      from tasks t order by t.id desc`),
    task: db.prepare('select * from tasks where id = ?'),
    notes: db.prepare('select * from notes where task_id = ? order by id desc limit ?'),
    noteCount: db.prepare('select count(*) c from notes where task_id = ?'),
    addNote: db.prepare('insert into notes (task_id, author, kind, text, created_at) values (?, ?, ?, ?, ?)'),
    taskDocs: db.prepare(
      'select id, task_id, title, length(content) size, author, created_at, updated_at, rev from docs where task_id = ? order by id',
    ),
    doc: db.prepare('select * from docs where id = ?'),
    legacyTask: db.prepare('select id from tasks where legacy = ?'),
    legacyDoc: db.prepare('select id from docs where legacy = ?'),
  };

  /** Транзакция: всё или ничего; вложенная (перенос → создание задачи) идёт внутри внешней */
  let depth = 0;
  const tx = (fn, immediate = false) => {
    if (depth) return fn();
    db.exec(immediate ? 'begin immediate' : 'begin');
    depth++;
    try {
      const r = fn();
      db.exec('commit');
      return r;
    } catch (e) {
      db.exec('rollback');
      throw e;
    } finally {
      depth--;
    }
  };

  const checks = openChecks(db, tx);
  /** Живой снимок воркера: публикует сам воркер (PUT /dev/worker), сайт только читает — lib/dev-worker.mjs */
  const workerSnapshot = openWorkerSnapshot(db);
  const files = openDevFiles(db, dataDir, {
    ...fileLimits,
    note: (taskId, by, text) => {
      const now = Date.now();
      tx(() => {
        q.addNote.run(taskId, by, 'note', text, now);
        db.prepare('update tasks set updated_at = ? where id = ?').run(now, taskId);
      });
    },
  });
  let dailyReports;
  const dailyStore = () => (dailyReports ??= openDailyReports(dataDir));
  /**
   * Машинный допуск по blocks: возвращает blockedReason, если у задачи есть невыполненные
   * предшественники (связи kind='blocks', где эта задача — target). Источник = предшественник.
   * Отсутствующий или dropped предшественник — не успех, блокировка остаётся.
   */
  function blockedReasonFor(taskId) {
    const ref = `#${taskId}`;
    const preds = db.prepare("select source from links where target = ? and kind = 'blocks'").all(ref);
    if (!preds.length) return null;
    for (const { source } of preds) {
      const predId = Number(source.slice(1));
      const pred = q.task.get(predId);
      if (!pred) return `Зависимость ${source} удалена — задача #${taskId} заблокирована`;
      if (pred.status !== 'done') {
        const label = STATUSES.find((s) => s.value === pred.status)?.label ?? pred.status;
        return `Задача #${predId} «${pred.title}» не завершена (${label}) — задача #${taskId} заблокирована`;
      }
    }
    return null;
  }

  /**
   * Проверка зависимостей перед постановкой задачи в очередь:
   * все предшественники (связи kind='blocks', где эта задача — target) должны иметь
   * статус 'done' или 'queued'; нет цикла через связи blocks.
   */
  function checkQueueDeps(taskId) {
    const ref = `#${taskId}`;
    const preds = db.prepare("select source from links where target = ? and kind = 'blocks'").all(ref);
    for (const { source } of preds) {
      const predId = Number(source.slice(1));
      if (predId === taskId)
        throw new HttpError(409, `Задача #${taskId} зависит сама от себя — нельзя поставить в очередь`);
      const pred = q.task.get(predId);
      if (!pred)
        throw new HttpError(409, `Предшественник ${source} не найден — задачу #${taskId} нельзя поставить в очередь`);
      if (pred.status !== 'done' && pred.status !== 'queued') {
        const label = STATUSES.find((s) => s.value === pred.status)?.label ?? pred.status;
        throw new HttpError(
          409,
          `Задача #${predId} «${pred.title}» не завершена (${label}) — задачу #${taskId} нельзя поставить в очередь, пока не выполнены зависимости`,
        );
      }
    }
    // Защита от цикла: обход по цепочке предшественников (source blocks target, target = эта задача)
    const visited = new Set();
    const stack = [taskId];
    while (stack.length) {
      const current = stack.pop();
      const rows = db.prepare("select source from links where target = ? and kind = 'blocks'").all(`#${current}`);
      for (const { source } of rows) {
        const id = Number(source.slice(1));
        if (id === taskId)
          throw new HttpError(
            409,
            `Задача #${taskId} зависит сама от себя через цепочку зависимостей — нельзя поставить в очередь`,
          );
        if (!visited.has(id)) {
          visited.add(id);
          stack.push(id);
        }
      }
    }
  }

  /** Незакрытые пункты чек-листа — остаток работы, который видно на карточке */
  function uncheckedItems(t) {
    return checks.view(t).checklist.filter((c) => !c.done);
  }

  /**
   * Маркеры остатка в тексте отчёта (#796, #804): «заблокировано», «не выполнено», «не удалось».
   * «Не проверено» маркером не считается: по правилам проекта отчёт обязан называть непроверенное.
   */
  const REMAINDER_RE =
    /заблокирован|блокер|не\s+выполн|невыполнен|не\s+удалось|невозможн|не\s+сдела|не\s+реализован|не\s+закончен|не\s+закрыт|не\s+готов|не\s+получилось|отложен|приостановлен|частично|остал(?:ось|ся|ась|ись)|оста[её]тся|остаются|оставля(?:ет|ют)/iu;
  /** Отрицание в той же строке: «блокер снят», «устранено», «больше не блокирует» — не остаток */
  const RESOLVED_RE = /снят|устран|решён|решен|больше не|не является|разблокирован|не блокиру|не\s+остав/iu;

  /** Строки текста, где заявлен невыполненный остаток */
  function remainderLines(value) {
    return String(value ?? '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && REMAINDER_RE.test(s) && !RESOLVED_RE.test(s));
  }

  /**
   * Почему задаче рано в «готово»: незакрытые пункты чек-листа, невыполненные предшественники и остаток,
   * заявленный в отчёте. Молча закрытая задача с остатком — ложь «готово»: пункты отмечают, остаток выносят
   * отдельной задачей либо закрывают явно — force=true и причина в note.
   */
  function closureGaps(t, said = '') {
    const gaps = [];
    const open = uncheckedItems(t);
    if (open.length)
      gaps.push(`не отмечены пункты (${open.length}): ${open.map((c) => `${c.num ?? '—'}) ${c.text}`).join('; ')}`);
    const br = blockedReasonFor(t.id);
    if (br) gaps.push(br);
    const lines = remainderLines(said);
    if (lines.length)
      gaps.push(
        `в отчёте заявлен остаток: ${lines
          .slice(0, 3)
          .map((l) => `«${l.length > 160 ? `${l.slice(0, 157)}…` : l}»`)
          .join('; ')}${lines.length > 3 ? ` и ещё ${lines.length - 3}` : ''}`,
      );
    return gaps;
  }

  /** Пустой остаток — null; force с причиной — причина (запись журнала делают вызывающие); иначе 409 */
  function closureWaiver(t, b, said = '') {
    const gaps = closureGaps(t, said);
    if (!gaps.length) return null;
    if (b?.force !== true)
      throw new HttpError(
        409,
        `Задача #${t.id} не может стать «готово»: ${gaps.join('; ')}. ` +
          'Остаток выносят отдельной задачей (dev_create) и убирают его пункты (dev_check remove) — либо закрывают ' +
          'явно: force=true и причина в note (пишется в журнал). Если это не остаток, а описание уже снятой ' +
          'проблемы — переформулируйте отчёт.',
        { closureGaps: gaps },
      );
    return text(b.note, 'note', LIMITS.note, { required: true });
  }

  /** Последний отчёт после последней смены статуса: его заявляет тот, кто закрывает задачу */
  function reportSinceStatus(t) {
    // По номеру записи, не по времени: несколько записей одной миллисекунды не должны путать порядок
    const since = db.prepare("select max(id) at from notes where task_id = ? and kind = 'status'").get(t.id)?.at;
    return (
      db
        .prepare(`select text from notes where task_id = ? and kind = 'report' and id > ? order by id desc limit 1`)
        .get(t.id, since ?? 0)?.text ?? ''
    );
  }

  const taskView = (r) => {
    const v = taskOut(r, checks.view(r));
    const br = blockedReasonFor(r.id);
    return br ? { ...v, blockedReason: br } : v;
  };

  const getTask = (id) => {
    const t = q.task.get(intId(id, 'задачи'));
    if (!t) throw new HttpError(404, `Нет задачи #${id}`);
    return t;
  };
  const getDoc = (id) => {
    const d = q.doc.get(intId(id, 'страницы плана'));
    if (!d) throw new HttpError(404, `Нет плана ${id}`);
    return d;
  };
  /** Сообщения сессии воркера: канал «воркер — сервер — сайт» и итоги попыток — lib/dev-session.mjs */
  const sessions = openSessionChannel(db, { getTask });
  const checkRev = (row, baseRev, what) => {
    if (!Number.isInteger(baseRev)) throw bad('baseRev — rev из последнего чтения');
    if (row.rev !== baseRev)
      throw new HttpError(409, `${what} изменилась после чтения (rev ${row.rev}, у вас ${baseRev}) — перечитайте`, {
        rev: row.rev,
      });
  };

  /** Поля задачи из тела запроса (только переданные) */
  function taskFields(b, creating) {
    if (b.workerMayTake !== undefined && typeof b.workerMayTake !== 'boolean') throw bad('workerMayTake — boolean');
    const f = {
      title: text(b.title, 'title', LIMITS.title, { required: creating }),
      body: text(b.body, 'body', LIMITS.body),
      kind: oneOf(b.kind, 'kind', KINDS),
      area: areaName(b.area),
      status: oneOf(b.status, 'status', STATUSES),
      priority: priority(b.priority),
      assignee: short(b.assignee, 'assignee', 40),
      branch: short(b.branch, 'branch', 120),
      project: short(b.project, 'project', 40),
      worker_may_take: b.workerMayTake === undefined ? undefined : Number(b.workerMayTake),
    };
    if (b.title !== undefined && !f.title) throw bad('title — не пустая строка');
    return Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined));
  }

  function createTask(b, by, { now = Date.now(), legacy = null, createdAt, updatedAt, doneAt } = {}) {
    if (!legacy && typeof b.body === 'string' && b.body.length > 2400)
      throw bad('Описание — до 2400 символов (примерно один экран). Подробный план прикрепите документом к задаче.');
    const f = { kind: 'feature', status: 'todo', priority: 1, ...taskFields(b, true) };
    if (f.status === 'queued' && f.worker_may_take === 0) throw new HttpError(409, 'Воркеру запрещено брать задачу');
    if (f.status === 'queued') {
      f.assignee = workerNick;
      f.queued_at ??= createdAt ?? now;
      f.queue_generation = 1;
    }
    const note = text(b.note, 'note', LIMITS.note);
    return tx(() => {
      const r = db
        .prepare(
          `insert into tasks (title, body, kind, area, status, priority, assignee, branch, project, checklist, author,
            created_at, updated_at, done_at, queued_at, queue_generation, legacy, worker_may_take) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          f.title,
          f.body ?? '',
          f.kind,
          f.area ?? null,
          f.status,
          f.priority,
          f.assignee ?? null,
          f.branch ?? null,
          f.project ?? null,
          '[]',
          by,
          createdAt ?? now,
          updatedAt ?? now,
          CLOSED.has(f.status) ? (doneAt ?? now) : null,
          f.queued_at ?? null,
          f.queue_generation ?? 0,
          legacy,
          f.worker_may_take ?? 1,
        );
      const id = Number(r.lastInsertRowid);
      if (f.status === 'queued') checkQueueDeps(id);
      if (b.checklist !== undefined) checks.addInitial(id, b.checklist, by, createdAt ?? now);
      // Новая задача сразу «готово» с неотмеченным остатком — та же ложь, что и закрытие (force + note)
      if (!legacy && f.status === 'done') closureWaiver(q.task.get(id), b);
      if (note) q.addNote.run(id, by, 'note', note, now);
      return id;
    });
  }

  /**
   * Очередь воркера: в queued задача принадлежит воркеру, поэтому чужой dev_start её не возьмёт. Выход из очереди
   * без явного исполнителя задачу освобождает. Из работы, проверки и закрытой в очередь не попасть. Момент
   * постановки (queued_at) — позиция в очереди: панель на сайте пересортировывает её, воркер забирает по порядку.
   */
  function queueFields(cur, f) {
    const status = f.status ?? cur.status;
    if (status === 'queued' && (f.worker_may_take ?? cur.worker_may_take) === 0)
      throw new HttpError(409, 'Воркеру запрещено брать задачу: сначала снимите её с очереди');
    if (status === 'queued') {
      if (!QUEUEABLE.has(cur.status))
        throw new HttpError(
          409,
          CLOSED.has(cur.status)
            ? `Задача #${cur.id} закрыта (${cur.status}): сначала переоткройте`
            : `Задачу #${cur.id} ведёт ${cur.assignee ?? 'другой агент'} (${cur.status}) — верните в «Надо» перед очередью`,
        );
      f.assignee = workerNick;
      if (cur.status !== 'queued') {
        f.queued_at = Date.now();
        // Новая постановка — новый идентификатор; пересортировка (queued_at) его не меняет
        f.queue_generation = (cur.queue_generation ?? 0) + 1;
        checkQueueDeps(cur.id);
      }
    } else if (cur.status === 'queued') {
      if (f.assignee === undefined && isWorker(cur.assignee)) f.assignee = null;
      f.queued_at = null;
    }
  }

  function updateTask(id, b, by) {
    const cur = getTask(id);
    const guarded =
      b.title !== undefined || b.body !== undefined || b.checklist !== undefined || b.workerMayTake !== undefined;
    if (guarded || b.baseRev !== undefined) checkRev(cur, b.baseRev, `Задача #${cur.id}`);
    const f = taskFields(b, false);
    queueFields(cur, f);
    const note = text(b.note, 'note', LIMITS.note);
    // Что заявляет закрывающий: текст своей записи и отчёт текущей попытки
    const said = [note, reportSinceStatus(cur)].filter(Boolean).join('\n');
    const now = Date.now();
    const changed = Object.keys(f).filter((k) => f[k] !== cur[k]);
    if (!changed.length && !note && b.checklist === undefined) return cur.id;
    tx(() => {
      const newStatus = f.status !== undefined ? f.status : cur.status;
      const listChanged = b.checklist !== undefined && checks.replace(cur, b.checklist, by, now);
      // Остаток проверяется по уже записанному списку: PATCH с готовым чек-листом и status=done проходит.
      // Причина закрытия с оговоркой — сам note запроса, он пишется ниже.
      if (newStatus === 'done' && cur.status !== 'done') closureWaiver(cur, b, said);
      if (f.status !== undefined && CLOSED.has(cur.status) && !CLOSED.has(f.status)) checks.migrate(cur);
      if (changed.length || listChanged) {
        const set = changed.map((k) => `${k} = ?`);
        const vals = changed.map((k) => f[k]);
        if (f.status !== undefined && f.status !== cur.status) {
          set.push('done_at = ?');
          vals.push(CLOSED.has(f.status) ? now : null);
          q.addNote.run(cur.id, by, 'status', `${cur.status} → ${f.status}`, now);
        }
        set.push('updated_at = ?', 'rev = rev + 1');
        db.prepare(`update tasks set ${set.join(', ')} where id = ?`).run(...vals, now, cur.id);
      }
      if (note) q.addNote.run(cur.id, by, b.noteKind === 'report' ? 'report' : 'note', note, now);
    });
    return cur.id;
  }

  /** Задачу ведёт другой агент: чужую не забираем без явного takeover */
  function checkOwner(t, by, takeover) {
    const other = t.assignee && t.assignee.toLowerCase() !== by.toLowerCase();
    if (other && ACTIVE.has(t.status) && takeover !== true)
      throw new HttpError(409, `Задачу #${t.id} ведёт ${t.assignee} (${t.status}) — спросите пользователя`);
  }

  function setStatus(t, status, by, now, extra = {}) {
    const f = { status, ...extra };
    const keys = Object.keys(f);
    tx(() => {
      if (status !== t.status) q.addNote.run(t.id, by, 'status', `${t.status} → ${status}`, now);
      db.prepare(
        `update tasks set ${keys.map((k) => `${k} = ?`).join(', ')}, done_at = ?, updated_at = ?, rev = rev + 1 where id = ?`,
      ).run(...keys.map((k) => f[k]), CLOSED.has(status) ? now : null, now, t.id);
    });
  }

  // The explicit top-level marker is intentional: older trackers reject it instead of
  // silently ignoring the nested immutable admission context and claiming an edited task.
  function startPinnedQueueTask(id, b, by, who, ordinary) {
    const claim = b.queueClaim;
    const admission = claim?.admission;
    const exactObject = (value, keys) =>
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).length === keys.length &&
      keys.every((key) => Object.hasOwn(value, key));
    if (
      (ordinary ? b.executorAdmission !== true : b.artifactOnlyAdmission !== true) ||
      Object.hasOwn(b, ordinary ? 'artifactOnlyAdmission' : 'executorAdmission') ||
      (ordinary ? ['reopen', 'takeover'] : ['branch', 'reopen', 'takeover']).some((key) => Object.hasOwn(b, key)) ||
      !exactObject(claim, ['id', 'generation', 'admission']) ||
      typeof claim.id !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(claim.id) ||
      !Number.isSafeInteger(claim.generation) ||
      claim.generation < 1 ||
      !exactObject(
        admission,
        ordinary ? ['devId', 'project', 'rev', 'executorId', 'profileId'] : ['devId', 'project', 'rev'],
      ) ||
      (ordinary &&
        (!['main', 'freellmapi'].includes(admission.executorId) ||
          admission.profileId === 'bounded-engineering-v1' ||
          typeof admission.profileId !== 'string' ||
          !/^[a-z][a-z0-9-]{0,47}$/.test(admission.profileId))) ||
      !Number.isSafeInteger(admission.devId) ||
      admission.devId < 1 ||
      typeof admission.project !== 'string' ||
      admission.project.length < 1 ||
      admission.project.length > 40 ||
      admission.project !== admission.project.trim() ||
      !Number.isSafeInteger(admission.rev) ||
      admission.rev < 1
    )
      throw bad('Не подтверждены поля назначения задачи');
    if (!isWorkerKey(who) || by.toLowerCase() !== 'ocworker')
      throw new HttpError(403, 'Допуск задачи требует ключа воркера');
    const branch = ordinary ? short(b.branch, 'branch', 120) : undefined;
    const note = text(b.note, 'note', LIMITS.note);
    return tx(() => {
      const t = getTask(id);
      const now = Date.now();
      if (
        t.id !== admission.devId ||
        t.project !== admission.project ||
        t.rev !== admission.rev ||
        t.queue_generation !== claim.generation ||
        t.status !== 'queued' ||
        !t.worker_may_take ||
        !(isWorker(t.assignee) || t.assignee?.toLowerCase() === 'opencode')
      )
        throw new HttpError(409, 'Постановка задачи изменилась');
      const sameQueue = (entry) =>
        entry?.devId === t.id &&
        entry.queueId === claim.id &&
        entry.queueGeneration === claim.generation &&
        entry.project === admission.project;
      if (ordinary) {
        const snapshot = workerSnapshot.getForExecutorAdmission(who, now);
        const other = admission.executorId === 'main' ? 'freellmapi' : 'main';
        const selected = snapshot?.currentByExecutor?.[admission.executorId];
        const competing = snapshot?.currentByExecutor?.[other];
        if (
          !sameQueue(selected) ||
          selected.executorId !== admission.executorId ||
          selected.executionProfileId !== admission.profileId ||
          selected.trackerRev !== admission.rev ||
          competing?.queueId === claim.id ||
          competing?.devId === t.id
        )
          throw new HttpError(409, 'Не подтверждены исполнитель и профиль задачи');
      } else {
        const snapshot = workerSnapshot.get();
        const entries = [
          snapshot?.current,
          ...Object.values(snapshot?.currentByExecutor ?? {}),
          ...Object.values(snapshot?.activeByProvider ?? {}),
          ...(snapshot?.waiting ?? []),
        ];
        if (
          snapshot?.publishedBy !== who.name ||
          !Number.isSafeInteger(snapshot.publishedAt) ||
          snapshot.publishedAt > now ||
          now - snapshot.publishedAt >= 120_000 ||
          !entries.some(sameQueue)
        )
          throw new HttpError(409, 'Не подтверждён снимок очереди задачи документации');
      }
      const br = blockedReasonFor(t.id);
      if (br) throw new HttpError(409, br, { blockedReason: br });
      checks.migrate(t);
      launch.available(t.id);
      setStatus(t, 'doing', by, now, { assignee: by, ...(branch !== undefined && { branch }) });
      if (note) q.addNote.run(t.id, by, 'note', note, now);
      return t.id;
    }, true);
  }

  const pair =
    attestAdmissionPair === undefined
      ? null
      : admissionPair({
          db,
          admission: admissionPrincipal,
          policy: ordinaryCheckPolicy,
          keys: ordinaryEvidenceKeys,
          attest: attestAdmissionPair,
          exclude: exclusionSource,
        });
  const verifyAdmissionExclusion = pair ? pair.verify : exclusionSource;
  const controllerPrincipal = pair?.controller ?? admissionPrincipal;
  // Идентичность поступает только после аутентификации запроса возможностей.
  let observedController;
  function allowEnrollment(who) {
    if (typeof verifyAdmissionExclusion !== 'function') return false;
    const actor = pair ? observedController : who;
    return (
      !!actor &&
      (!pair || (who.id === admissionPrincipal && actor.id === pair.controller)) &&
      authorizeReconciliationController?.(actor) === true &&
      authorizeReconciliationControl?.(actor) === true
    );
  }
  const startReceiptGet = db.prepare('select * from worker_start_receipt where task_id=?');
  function readStartReceipt(id, identity, who) {
    if (!isWorkerKey(who) || typeof who.id !== 'string' || !who.id) throw new HttpError(403, 'Нужен ключ исполнителя');
    if (!/^[a-f0-9-]{36}$/.test(identity ?? '')) throw bad('Неверная идентичность запуска');
    const t = getTask(id);
    const r = startReceiptGet.get(t.id);
    if (
      !r ||
      (pair
        ? r.principal !== pair.owner || ![admissionPrincipal, pair.controller].includes(who.id)
        : r.principal.startsWith('pair:') || r.principal !== who.id) ||
      r.identity !== identity ||
      t.status !== 'doing' ||
      t.rev !== r.committed_rev ||
      t.project !== r.project ||
      t.queue_generation !== r.generation ||
      t.assignee !== r.holder ||
      t.claim_id
    )
      throw new HttpError(404, 'Текущая квитанция запуска не найдена');
    return {
      task: taskView(t),
      startReceipt: {
        schema: 1,
        state: 'current',
        devId: t.id,
        project: r.project,
        queueId: r.queue_id,
        generation: r.generation,
        attempt: r.attempt,
        claimIdentity: r.identity,
        holder: r.holder,
        committedRev: r.committed_rev,
      },
    };
  }

  if (ordinaryEvidenceKeys && (ordinaryLaunchControl !== true || verifyReconciliationAuthority !== undefined))
    throw new Error('Для подписанных свидетельств нужен отдельный контроллер v3');
  const scopedSnapshot = (who, now, mode, after) =>
    scopedReconciliation?.snapshot(who, now, mode, workerSnapshot.getForExecutorAdmission, after);
  if (
    ordinaryLaunchControl &&
    ((!ordinaryEvidenceKeys && typeof verifyReconciliationAuthority !== 'function') ||
      typeof authorizeReconciliationControl !== 'function' ||
      typeof authorizeReconciliationController !== 'function' ||
      scopedReconciliation)
  )
    throw new Error('Нужен отдельный упорядоченный контроллер');
  openAdminCancellationLedger(db);
  const launch = openOrdinaryLaunch(db, ordinaryLaunchControl);
  upgradeEngineeringCancellationGuard(db);
  let returnEngineeringStopped;
  if (pair && ordinaryCheckPolicy?.engineeringScope) {
    db.exec(`create table if not exists ordinary_engineering_stopped_return(
      claim text primary key, completion text unique not null, task_id integer not null,
      from_rev integer not null, to_rev integer not null, generation integer not null,
      report_id integer not null, recorded_at integer not null);
      create trigger if not exists ordinary_engineering_stopped_return_no_update before update on ordinary_engineering_stopped_return
      begin select raise(abort,'OCW_STOP_RETURN_IMMUTABLE'); end;
      create trigger if not exists ordinary_engineering_stopped_return_no_delete before delete on ordinary_engineering_stopped_return
      begin select raise(abort,'OCW_STOP_RETURN_IMMUTABLE'); end;`);
    returnEngineeringStopped = (binding, proof, evidenceValidUntil) => {
      const start = binding.start,
        task = getTask(start.devId);
      const denied = () => {
        throw new HttpError(409, 'Безопасный возврат engineering не подтверждён');
      };
      if (
        !db.isTransaction ||
        proof.kind !== 'releasable' ||
        proof.safeToReturn !== true ||
        start.devId !== ordinaryCheckPolicy.devId ||
        start.project !== ordinaryCheckPolicy.project ||
        start.generation !== ordinaryCheckPolicy.generation ||
        start.attempt !== ordinaryCheckPolicy.attempt ||
        start.queueId !== ordinaryCheckPolicy.queueId ||
        start.committedRev !== ordinaryCheckPolicy.baseRev + 1 ||
        proof.invocation !== ordinaryCheckPolicy.invocation ||
        binding.principal !== pair.controller ||
        task.status !== 'doing' ||
        task.project !== start.project ||
        task.queue_generation !== start.generation ||
        task.rev !== start.committedRev ||
        task.assignee !== start.holder ||
        task.branch !== ordinaryCheckPolicy.branch ||
        task.claim_id !== null ||
        task.claim_ttl !== null ||
        task.claim_expires_at !== null
      )
        denied();
      const admission = db
        .prepare('select digest,state_version from task_admissions where task_id=? and identity=?')
        .get(start.devId, start.claimIdentity);
      if (
        !admission ||
        typeof exclusionSource !== 'function' ||
        exclusionSource(
          Object.freeze({
            principal: binding.principal,
            start: Object.freeze({ ...start }),
            completionId: binding.completionId,
            fence: binding.fence,
            admissionDigest: admission.digest,
            stateVersion: admission.state_version,
          }),
        ) !== true
      )
        denied();
      const now = Date.now();
      if (!Number.isSafeInteger(evidenceValidUntil) || evidenceValidUntil <= now) denied();
      // The released attempt's queue position is no longer active. Keep the
      // immutable admission/closure history, but expose a genuinely open card.
      setStatus(task, 'todo', start.holder, now, { assignee: null, queued_at: null });
      const after = getTask(start.devId);
      if (
        after.status !== 'todo' ||
        after.assignee !== null ||
        after.queued_at !== null ||
        after.rev !== start.committedRev + 1 ||
        after.queue_generation !== start.generation ||
        after.project !== start.project
      )
        denied();
      db.prepare('insert into ordinary_engineering_stopped_return values(?,?,?,?,?,?,?,?)').run(
        start.claimIdentity,
        binding.completionId,
        start.devId,
        start.committedRev,
        after.rev,
        start.generation,
        binding.reportId,
        now,
      );
    };
  }
  const evidence =
    ordinaryEvidenceKeys &&
    openOrdinaryEvidence(db, ordinaryEvidenceKeys, ordinaryCheckPolicy?.engineeringScope, returnEngineeringStopped);
  const verifyTerminal = evidence ? evidence.verify : verifyReconciliationAuthority;
  const attemptReconciliation = openAttemptReconciliation({
    db,
    tx,
    checks,
    getTask,
    readStartReceipt,
    setStatus,
    getFreshSnapshot: scopedReconciliation
      ? (who, now, { task }) => scopedSnapshot(who, now, 'terminal', task.updated_at)
      : (who, now, { startReceipt }) => {
          const snapshot = workerSnapshot.getForExecutorAdmission(who, now);
          if (ordinaryLaunchControl) launch.assigned(startReceipt, snapshot, true);
          return snapshot;
        },
    verifyAuthority:
      typeof verifyTerminal === 'function'
        ? (binding) => {
            // Политика могла появиться после открытия соединения. Проверяем под блокировкой записи.
            if (
              !evidence &&
              db.prepare("select 1 from sqlite_master where type='table' and name='ordinary_check_policy'").get()
            )
              throw new HttpError(409, 'Для приёмки нужны закреплённые ключи свидетельств');
            const proof = verifyTerminal(binding);
            launch.commit(binding, proof);
            if (pair && proof?.kind === 'accepted' && proof.deliverySatisfied === true)
              commitPinnedChecklist(db, ordinaryCheckPolicy, getTask(binding.start.devId));
            return proof;
          }
        : undefined,
    verifyRecoveredAuthority: pair && ordinaryCheckPolicy?.engineeringScope && evidence
      ? (binding,control,fresh,commit) => {
        const proof=evidence.verifiedAcceptedRecovery(binding,control);
        verifyEngineeringAcceptedRecovery(fresh,{operatorKey:ordinaryCheckPolicy.operatorKey,
          effectKey:ordinaryEvidenceKeys.witness,binding,witness:proof.witness,
          engineeringScope:ordinaryCheckPolicy.engineeringScope,control});
        if (commit) {
          launch.commit(binding,proof);
          commitPinnedChecklist(db,ordinaryCheckPolicy,getTask(binding.start.devId));
        }
        return proof;
      } : undefined,
    verifyAdmissionExclusion,
    launchRevocation: launch.revocation,
    pairOwner: pair?.owner,
    orderedControl: typeof authorizeReconciliationControl === 'function',
  });

  const approveCheck =
    ordinaryCheckPolicy && openPinnedOrdinaryCheck(db, ordinaryEvidenceKeys, ordinaryCheckPolicy, pair?.owner);
  const noStart =
    pair &&
    ordinaryNoStartRequest &&
    openNoStartFence(
      db,
      {
        ...ordinaryNoStartRequest,
        owner: pair.owner,
        controller: pair.controller,
        controllerKey: ordinaryEvidenceKeys.controller,
      },
      tx,
      getTask,
    );

  const autoLifecycle =
    ordinaryCheckPolicy?.engineeringScope &&
    pair &&
    attemptReconciliation &&
    openAutonomousEngineeringLifecycle({
      db,
      tx,
      policy: ordinaryCheckPolicy,
      pair,
      readStartReceipt,
      fence: attemptReconciliation.fence,
      readControl: attemptReconciliation.orderedControl?.read,
      exclude: exclusionSource,
      approveCheck,
      addNote: q.addNote,
    });
  function routeAttemptReconciliation(method, parts, params, b, who) {
    // The production composition provides neither callback. A Pack worker/admin key by itself
    // must not become controller authority by using this route, or by supplying "by".
    const notFound = () => new HttpError(404, 'Нет такого адреса');
    if (!attemptReconciliation || typeof authorizeReconciliationController !== 'function') throw notFound();
    if (who?.role !== 'worker' || !isWorkerKey(who) || authorizeReconciliationController(who) !== true)
      throw new HttpError(403, 'Нужна выделенная идентичность контроллера сверки');

    if (pair && who.id !== pair.controller) throw new HttpError(403, 'Не назначенный контроллер');
    const ordered = attemptReconciliation.orderedControl;
    // Configure the dedicated authority explicitly. An opted-in v2 instance never
    // negotiates v1 fallback with a caller that cannot participate in ordered stop.
    if (ordered && authorizeReconciliationControl(who) !== true)
      throw new HttpError(403, 'Нужна идентичность упорядоченного управления');
    const [resource, id, action] = parts;
    autoLifecycle?.assertCompletion(action, b);
    if (
      resource === 'tasks' &&
      ['reconciliation-report', 'reconciliation-check-signed'].includes(action) &&
      method === 'POST' &&
      parts.length === 3 &&
      ![...params].length
    ) {
      if (!autoLifecycle) throw notFound();
      return [
        200,
        action === 'reconciliation-report' ? autoLifecycle.report(id, who, b) : autoLifecycle.checkSigned(id, who, b),
      ];
    }
    if (resource === 'worker' && parts.length === 2 && method === 'GET' && ![...params].length) {
      if (pair) observedController = Object.freeze({ id: who.id, via: who.via, role: who.role, name: who.name });
      return [
        200,
        {
          reconciliation: {
            version: ordinaryLaunchControl ? 3 : ordered ? 2 : 1,
            ...(evidence &&
              controllerPrincipal === who.id &&
              typeof verifyAdmissionExclusion === 'function' && { admittedLaunch: 'invocation-v1' }),
            ...(noStart ? { noStartFence: 'never-admitted-v1' } : {}),
            ...(evidence ? { evidence: 'signed-pair-v1', ...(pair && { stopEvidence: 'revoked-pair-v1' }) } : {}),
            ...(ordinaryLaunchControl ? { launchFence: 'consume-once-v1', revokeOutcome: 'terminal-launch-v1' } : {}),
            exactStartReceipt: true,
            terminalReceipt: true,
            ...(ordered && { controlFence: 'server-cas-v1' }),
          },
        },
      ];
    }
    if (resource !== 'tasks' || parts.length !== 3 || !/^[1-9]\d*$/.test(id ?? '') || !Number.isSafeInteger(Number(id)))
      throw notFound();
    const devId = Number(id);
    if (action === 'reconciliation-no-start' && method === 'POST' && ![...params].length) {
      if (!noStart) throw notFound();
      return [200, noStart(devId, who, b)];
    }
    pair?.authorize(
      devId,
      method === 'GET' ? params.get('claimIdentity') : b.claimIdentity,
      action === 'reconcile-receipt' ? params.get('completionId') : null,
    );
    const one = (key) => params.getAll(key).length === 1 && [...params].length === 1;
    if (
      action ===
        (ordinaryLaunchControl
          ? 'reconcile-start-exclusive'
          : ordered
            ? 'reconcile-start-ordered'
            : 'reconcile-start') &&
      method === 'POST' &&
      ![...params].length
    ) {
      // The versioned URL is intentional: an older Pack must 404, never fall back to a
      // generic start that might ignore fields intended to fence admission.
      rejectUnknown(b, [
        'branch',
        'queueClaim',
        'executorId',
        'profileId',
        'baseRev',
        ...(ordinaryLaunchControl ? ['invocation'] : []),
      ]);
      const c = b.queueClaim;
      const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
      if (
        !c ||
        Object.keys(c).sort().join(',') !== 'attempt,claimIdentity,generation,id' ||
        !uuid.test(c.id ?? '') ||
        !uuid.test(c.claimIdentity ?? '') ||
        !Number.isSafeInteger(c.generation) ||
        c.generation < 1 ||
        !Number.isSafeInteger(c.attempt) ||
        c.attempt < 1 ||
        !Number.isSafeInteger(b.baseRev) ||
        b.baseRev < 1 ||
        !['main', 'freellmapi'].includes(b.executorId) ||
        b.profileId === 'bounded-engineering-v1' ||
        !/^[a-z][a-z0-9-]{0,47}$/.test(b.profileId ?? '')
      )
        throw bad('Не подтверждены поля назначения сверяемой попытки');
      return tx(() => {
        const card = getTask(devId);
        const snapshot = scopedReconciliation
          ? scopedSnapshot(who, Date.now(), 'start')
          : workerSnapshot.getForExecutorAdmission(who, Date.now());
        const selected = snapshot?.currentByExecutor?.[b.executorId];
        const other = b.executorId === 'main' ? 'freellmapi' : 'main';
        const competing = snapshot?.currentByExecutor?.[other];
        if (
          card.status !== 'queued' ||
          card.rev !== b.baseRev ||
          !card.project ||
          !snapshot?.currentByExecutor ||
          !Object.hasOwn(snapshot.currentByExecutor, other) ||
          selected?.devId !== devId ||
          selected.queueId !== c.id ||
          selected.queueGeneration !== c.generation ||
          selected.project !== card.project ||
          selected.trackerRev !== b.baseRev ||
          selected.executorId !== b.executorId ||
          selected.executionProfileId !== b.profileId ||
          competing?.devId === devId ||
          competing?.queueId === c.id
        )
          throw new HttpError(409, 'Текущая постановка или исполнитель изменились');
        startTask(
          devId,
          { branch: b.branch, queueClaim: c },
          'ocworker',
          who,
          scopedReconciliation ? snapshot : undefined,
        );
        const body = readStartReceipt(devId, c.claimIdentity, who);
        if (ordered) ordered.enroll(devId, who, body.startReceipt);
        if (ordinaryLaunchControl) {
          launch.assigned(body.startReceipt, snapshot);
          launch.enroll(body.startReceipt, who.id, b.invocation);
        }
        return [200, body];
      }, true);
    }
    if (ordinaryLaunchControl && action === 'reconcile-launch' && method === 'POST' && ![...params].length) {
      rejectUnknown(b, ['claimIdentity', 'invocation', 'stateVersion', 'expiresAt']);
      return tx(() => {
        const { startReceipt } = readStartReceipt(devId, b.claimIdentity, who);
        const admitted = db
          .prepare('select digest,state_version from task_admissions where task_id=? and identity=?')
          .get(devId, b.claimIdentity);
        if (admitted) {
          const task = getTask(devId);
          if (
            !evidence ||
            who.id !== controllerPrincipal ||
            b.stateVersion !== admitted.state_version ||
            task.status !== 'doing' ||
            task.rev !== startReceipt.committedRev ||
            task.claim_id
          )
            throw new HttpError(409, 'Адресный запуск не подтверждён');
          requireLaunchExclusion(verifyAdmissionExclusion, {
            phase: 'consume',
            principal: who.id,
            start: startReceipt,
            invocation: b.invocation,
            admissionDigest: admitted.digest,
            stateVersion: admitted.state_version,
            expiresAt: b.expiresAt,
          });
        } else {
          rejectUnknown(b, ['claimIdentity', 'invocation']);
          launch.assigned(startReceipt, workerSnapshot.getForExecutorAdmission(who, Date.now()));
        }
        return [200, { launch: launch.consume(startReceipt, who.id, b.invocation) }];
      }, true);
    }
    if (
      pair &&
      evidence &&
      ordered &&
      action === 'reconciliation-stop-evidence' &&
      method === 'POST' &&
      ![...params].length
    ) {
      rejectUnknown(b, ['payload', 'signature', 'source', 'claimIdentity']);
      return tx(
        () => [
          200,
          evidence.publishStopped(b, who.id, (binding, historical) =>
            ordered.stopBinding(devId, who, binding, historical),
          ),
        ],
        true,
      );
    }
    if (evidence && action === 'reconciliation-evidence' && method === 'POST' && ![...params].length) {
      rejectUnknown(b, ['payload', 'signature', 'source', 'claimIdentity']);
      return tx(() => {
        const { startReceipt } = readStartReceipt(devId, b.claimIdentity, who);
        const fence = attemptReconciliation.fence(devId, who, b.claimIdentity);
        return [200, evidence.publish(b, who.id, startReceipt, fence)];
      }, true);
    }
    if (ordered && action === 'reconciliation-arm' && method === 'POST' && ![...params].length)
      return [200, { control: ordered.arm(devId, who, b) }];
    if (ordered && action === 'reconciliation-revoke' && method === 'POST' && ![...params].length)
      return [200, { control: ordered.revoke(devId, who, b) }];
    if (ordered && action === 'reconciliation-control' && method === 'GET' && one('claimIdentity'))
      return [200, { control: ordered.read(devId, who, params.get('claimIdentity')) }];
    if (action === 'reconciliation-fence' && method === 'GET' && one('claimIdentity'))
      return [200, { fence: attemptReconciliation.fence(devId, who, params.get('claimIdentity')) }];
    if (
      action === (ordered ? 'reconcile-attempt-ordered' : 'reconcile-attempt') &&
      method === 'POST' &&
      ![...params].length
    )
      return [200, { receipt: attemptReconciliation.reconcile(devId, who, b) }];
    if (action === 'reconciliation-accepted-recovery' && method === 'POST' && ![...params].length) {
      if (!attemptReconciliation.recoverAccepted) throw notFound();
      return [200,{receipt:attemptReconciliation.recoverAccepted(devId,who,b)}];
    }
    if (action === 'reconcile-receipt' && method === 'GET' && one('completionId'))
      return [200, { receipt: attemptReconciliation.read(devId, who, params.get('completionId')) }];
    throw notFound();
  }

  /** Начать работу: в работе, исполнитель — автор запроса, ветка. Закрытую — только с reopen */
  function startTask(id, b, by, who, protectedSnapshot) {
    if (
      pair &&
      (ordinaryCheckPolicy.devId === Number(id) ||
        protectedTaskIds.includes(Number(id)) ||
        protectedSnapshot ||
        ['queueClaim', 'executorAdmission', 'artifactOnlyAdmission'].some((key) => Object.hasOwn(b, key)))
    )
      throw new HttpError(409, 'Только адресный запуск');
    launch.available(Number(id));

    if (
      !protectedSnapshot &&
      (b.queueClaim !== undefined || b.executorAdmission !== undefined || b.artifactOnlyAdmission !== undefined)
    )
      legacy?.ready();
    if (scopedReconciliation?.reserved(Number(id)) && (!protectedSnapshot || !scopedReconciliation.authorize(who)))
      throw new HttpError(409, 'Задача зарезервирована для отдельной сверки');
    if (protectedSnapshot && getTask(id).claim_id) throw new HttpError(409, 'У задачи уже есть активный исполнитель');
    rejectUnknown(b, [
      'branch',
      'reopen',
      'takeover',
      'note',
      'by',
      'queueClaim',
      'artifactOnlyAdmission',
      'executorAdmission',
    ]);
    if (Object.hasOwn(b, 'executorAdmission')) return startPinnedQueueTask(id, b, by, who, true);
    if (Object.hasOwn(b, 'artifactOnlyAdmission') || (b.queueClaim && Object.hasOwn(b.queueClaim, 'admission')))
      return startPinnedQueueTask(id, b, by, who, false);
    const t = getTask(id);
    if (CLOSED.has(t.status) && b.reopen !== true)
      throw new HttpError(409, `Задача #${t.id} закрыта (${t.status}): переоткрыть — reopen=true`);
    if ((isWorker(by) || by.toLowerCase() === 'ocworker' || b.queueClaim !== undefined) && !t.worker_may_take)
      throw new HttpError(409, `Воркеру запрещено брать #${t.id}`);
    // Переименование воркера не даёт права на ручной OpenCode или чужую работу.
    // Поколение защищает от снятия и повторной постановки, снимок — от выдуманного queue-id.
    const requestedReceipt =
      Object.hasOwn(b.queueClaim ?? {}, 'claimIdentity') || Object.hasOwn(b.queueClaim ?? {}, 'attempt');
    if (requestedReceipt) {
      const c = b.queueClaim;
      if (!isWorkerKey(who) || typeof who.id !== 'string' || !who.id || by.toLowerCase() !== 'ocworker')
        throw new HttpError(403, 'Нужен ключ исполнителя');
      if (
        !/^[a-f0-9-]{36}$/.test(c.claimIdentity ?? '') ||
        !/^[a-f0-9-]{36}$/.test(c.id ?? '') ||
        !Number.isSafeInteger(c.attempt) ||
        c.attempt < 1 ||
        !t.project
      )
        throw bad('Неверная привязка попытки');
      if (t.status !== 'queued') {
        const existing = readStartReceipt(t.id, c.claimIdentity, who).startReceipt;
        if (
          existing.queueId !== c.id ||
          existing.generation !== c.generation ||
          existing.attempt !== c.attempt ||
          existing.holder !== by ||
          (b.branch !== undefined && b.branch !== t.branch)
        )
          throw new HttpError(409, 'Запуск уже подтверждён для другой попытки');
        return t.id;
      }
    }
    let workerClaim = false;
    if (b.queueClaim !== undefined && t.status === 'queued') {
      const claim = b.queueClaim;
      const snapshot =
        protectedSnapshot ??
        (requestedReceipt ? workerSnapshot.getForExecutorAdmission(who, Date.now()) : workerSnapshot.get());
      const entries = [
        snapshot?.current,
        ...Object.values(snapshot?.currentByExecutor ?? {}),
        ...Object.values(snapshot?.activeByProvider ?? {}),
        ...(snapshot?.waiting ?? []),
      ];
      workerClaim =
        isWorkerKey(who) &&
        by.toLowerCase() === 'ocworker' &&
        (isWorker(t.assignee) || t.assignee?.toLowerCase() === 'opencode') &&
        claim &&
        typeof claim.id === 'string' &&
        /^[\w-]{1,64}$/.test(claim.id) &&
        Number.isSafeInteger(claim.generation) &&
        claim.generation > 0 &&
        claim.generation === t.queue_generation &&
        snapshot?.publishedBy === who.name &&
        Date.now() - snapshot.publishedAt < 120_000 &&
        entries.some(
          (entry) =>
            entry?.devId === t.id &&
            entry.queueId === claim.id &&
            (!requestedReceipt || (entry.queueGeneration === claim.generation && entry.project === t.project)),
        );
      if (!workerClaim) throw new HttpError(409, `Не подтверждена запись очереди воркера для задачи #${t.id}`);
    }
    if (!workerClaim) checkOwner(t, by, b.takeover);
    const branch = short(b.branch, 'branch', 120);
    const note = text(b.note, 'note', LIMITS.note);
    const now = Date.now();
    tx(() => {
      if (requestedReceipt) {
        const current = getTask(t.id);
        if (
          current.status !== 'queued' ||
          current.rev !== t.rev ||
          current.queue_generation !== b.queueClaim.generation
        )
          throw new HttpError(409, 'Постановка изменилась');
      }
      const br = blockedReasonFor(t.id);
      if (br) throw new HttpError(409, br, { blockedReason: br });
      checks.migrate(t);
      launch.available(t.id);
      setStatus(t, 'doing', by, now, { assignee: by, ...(branch !== undefined && { branch }) });
      if (note) q.addNote.run(t.id, by, 'note', note, now);
      if (requestedReceipt) {
        const after = getTask(t.id);
        const c = b.queueClaim;
        db.prepare(
          `insert into worker_start_receipt values (?,?,?,?,?,?,?,?,?)
          on conflict(task_id) do update set principal=excluded.principal,queue_id=excluded.queue_id,
          generation=excluded.generation,attempt=excluded.attempt,identity=excluded.identity,
          project=excluded.project,holder=excluded.holder,committed_rev=excluded.committed_rev`,
        ).run(t.id, who.id, c.id, c.generation, c.attempt, c.claimIdentity, after.project, by, after.rev);
      }
    }, requestedReceipt);
    return t.id;
  }

  /** Атомарно готовит очередь; запуск остаётся за обычным start с проверкой поколения и владельца. */
  function prepareDependencies(id, b, by, who) {
    rejectUnknown(b, ['by', 'baseRev', 'projects']);
    if (
      b.projects !== undefined &&
      (!Array.isArray(b.projects) ||
        !b.projects.length ||
        b.projects.length > 100 ||
        !b.projects.every((p) => typeof p === 'string' && p.length <= 40))
    )
      throw bad('projects — непустой список доступных проектов');
    if (!isWorkerKey(who)) throw new HttpError(403, 'Подготовка цепочки требует ключ admin/worker');
    return tx(() => {
      const target = getTask(id);
      if (b.baseRev !== undefined) checkRev(target, b.baseRev, `Задача #${target.id}`);
      if (target.status !== 'queued') throw new HttpError(409, `Задача #${target.id} не в очереди`);
      const chain = [];
      const visited = new Set();
      const visiting = new Set();
      const visit = (taskId) => {
        if (visiting.has(taskId)) throw new HttpError(409, `Цикл зависимостей у #${taskId}`);
        if (visited.has(taskId)) return;
        const task = getTask(taskId);
        if (task.status === 'done') return;
        if (b.projects && task.project && !b.projects.includes(task.project))
          throw new HttpError(409, `Проект ${task.project} задачи #${task.id} недоступен воркеру`);
        if (!task.worker_may_take) throw new HttpError(409, `Воркеру запрещено брать #${task.id}`);
        if (!QUEUEABLE.has(task.status))
          throw new HttpError(
            409,
            `Предшественник #${task.id} недоступен (${task.status}, ${task.assignee ?? 'без исполнителя'})`,
          );
        if (task.assignee && !isWorker(task.assignee) && task.assignee.toLowerCase() !== 'ocworker')
          throw new HttpError(409, `Задача #${task.id} назначена ${task.assignee}`);
        visiting.add(taskId);
        const preds = db
          .prepare("select source from links where target = ? and kind = 'blocks' order by id")
          .all('#' + taskId);
        for (const { source } of preds) {
          if (!/^#[1-9]\d*$/.test(source)) throw new HttpError(409, `Неподдерживаемая зависимость ${source}`);
          visit(Number(source.slice(1)));
        }
        visiting.delete(taskId);
        visited.add(taskId);
        chain.push(task);
      };
      visit(target.id);
      const current = db
        .prepare("select id from tasks where status = 'queued' order by queued_at, id")
        .all()
        .map((t) => t.id);
      const ids = chain.map((t) => t.id);
      // Незаблокированная цель и повторная подготовка ничего не переставляют.
      if (chain.length === 1 || ids.every((id, i) => current[i] === id)) return { ids, changed: false };
      const now = Date.now();
      const base =
        Math.min(now, db.prepare("select min(queued_at) n from tasks where status = 'queued'").get().n ?? now) -
        chain.length;
      chain.forEach((task, i) => {
        db.prepare(
          `update tasks set status = 'queued', assignee = ?, queued_at = ?,
          queue_generation = queue_generation + ?, updated_at = ?, rev = rev + 1 where id = ?`,
        ).run(workerNick, base + i, task.status === 'queued' ? 0 : 1, now, task.id);
        if (task.status !== 'queued') q.addNote.run(task.id, by, 'status', `${task.status} → queued`, now);
      });
      q.addNote.run(
        target.id,
        by,
        'note',
        `Перед задачей подготовлена цепочка: ${ids.map((n) => '#' + n).join(' → ')}`,
        now,
      );
      return { ids, changed: true };
    });
  }

  /**
   * Закончить работу: отчёт обязателен. «Готово» с неотмеченными пунктами или невыполненным предшественником —
   * отказ, если остаток не вынесен и оговорку не назвали явно (force=true + причина в note).
   */
  function finishTask(id, b, by) {
    rejectUnknown(b, ['report', 'status', 'takeover', 'by', 'force', 'note']);
    const t = getTask(id);
    const report = text(b.report, 'report', LIMITS.note, { required: true });
    const status = b.status === undefined ? 'done' : oneOf(b.status, 'status', [...CLOSED]);
    if (CLOSED.has(t.status))
      throw new HttpError(409, `Задача #${t.id} уже закрыта (${t.status}). Дополнить отчёт — запись журнала с report`);
    checkOwner(t, by, b.takeover);
    const waiver = status === 'done' ? closureWaiver(t, b, report) : null;
    const now = Date.now();
    tx(() => {
      setStatus(t, status, by, now, waiver ? { report_gaps: 1 } : {});
      if (waiver) q.addNote.run(t.id, by, 'note', `Закрыто с оговоркой — ${waiver}`, now);
      q.addNote.run(t.id, by, 'report', report, now);
      if (status === 'done') {
        const deps = db.prepare("select source from links where target = ? and kind = 'blocks'").all('#' + t.id);
        for (const { source } of deps) {
          const depId = Number(source.slice(1));
          if (blockedReasonFor(depId) === null) {
            q.addNote.run(depId, by, 'note', `Блокировка снята: задача #${t.id} завершена, теперь можно начинать`, now);
          }
        }
      }
    });
    return t.id;
  }

  function taskFull(id, noteLimit) {
    const t = getTask(id);
    return {
      task: taskView(t),
      notes: q.notes.all(t.id, noteLimit).map(noteOut).reverse(),
      noteCount: q.noteCount.get(t.id).c,
      docs: q.taskDocs.all(t.id).map((d) => docOut(d)),
      links: links.forTask(t.id),
      files: files.list(t.id),
    };
  }

  function docFields(b, creating) {
    const f = {
      title: text(b.title, 'title', LIMITS.title, { required: creating }),
      content: text(b.content, 'content', LIMITS.doc),
    };
    if (b.task !== undefined) f.task_id = b.task === null || b.task === '-' ? null : getTask(b.task).id;
    return Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined));
  }

  function createDoc(b, by, { now = Date.now(), legacy = null, createdAt, updatedAt } = {}) {
    const f = docFields(b, true);
    const r = db
      .prepare(
        'insert into docs (task_id, title, content, author, created_at, updated_at, legacy) values (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(f.task_id ?? null, f.title, f.content ?? '', by, createdAt ?? now, updatedAt ?? now, legacy);
    return Number(r.lastInsertRowid);
  }

  function updateDoc(id, b) {
    const cur = getDoc(id);
    checkRev(cur, b.baseRev, `Страница плана ${cur.id}`);
    const f = docFields(b, false);
    const keys = Object.keys(f).filter((k) => f[k] !== cur[k]);
    if (keys.length)
      db.prepare(
        `update docs set ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ?, rev = rev + 1 where id = ?`,
      ).run(...keys.map((k) => f[k]), Date.now(), cur.id);
    return cur.id;
  }

  /**
   * Разовый перенос из Firestore (scripts/dev-migrate.mjs). Повтор безопасен: записи с тем же legacy пропускаются.
   * tasks: [{ legacy, ...поля, by, createdAt, updatedAt, doneAt, notes: [{ author, text, createdAt }] }],
   * docs: [{ legacy, title, content, task (legacy задачи), by, createdAt, updatedAt }]
   */
  function importLegacy(body) {
    const out = { tasks: 0, docs: 0, skipped: 0 };
    tx(() => {
      for (const t of body?.tasks ?? []) {
        if (q.legacyTask.get(String(t.legacy))) {
          out.skipped++;
          continue;
        }
        const id = createTask(t, String(t.by || 'неизвестно'), {
          legacy: String(t.legacy),
          createdAt: t.createdAt,
          updatedAt: t.updatedAt,
          doneAt: t.doneAt,
        });
        for (const n of t.notes ?? [])
          q.addNote.run(id, n.author, n.kind ?? 'note', n.text, n.createdAt ?? t.createdAt);
        out.tasks++;
      }
      for (const d of body?.docs ?? []) {
        if (q.legacyDoc.get(String(d.legacy))) {
          out.skipped++;
          continue;
        }
        const task = d.task ? (q.legacyTask.get(String(d.task))?.id ?? null) : null;
        createDoc({ ...d, task: undefined }, String(d.by || 'неизвестно'), {
          legacy: String(d.legacy),
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
        });
        if (task) db.prepare('update docs set task_id = ? where legacy = ?').run(task, String(d.legacy));
        out.docs++;
      }
    });
    return out;
  }

  // ---------------------------------------------------------------- бэкап раз в сутки

  const backupDir = path.join(dataDir, 'dev-backup');
  function backup() {
    try {
      fs.mkdirSync(backupDir, { recursive: true });
      const day = new Date().toISOString().slice(0, 10).replaceAll('-', '');
      const file = path.join(backupDir, `dev-${day}.db`);
      if (!fs.existsSync(file)) db.exec(`vacuum into '${file.replaceAll("'", "''")}'`);
      const old = fs
        .readdirSync(backupDir)
        .filter((f) => /^dev-\d{8}\.db$/.test(f))
        .sort()
        .slice(0, -backupDays);
      for (const f of old) fs.rmSync(path.join(backupDir, f));
    } catch (e) {
      console.error(`бэкап dev.db: ${e.message}`);
    }
  }
  backup();
  setInterval(backup, 6 * 3600_000).unref();

  // Перенос чек-листов открытых задач на записи; закрытые остаются в старом формате. Снимок — чтобы можно было откатить
  const pending = checks.pendingTasks();
  if (pending.length) {
    fs.mkdirSync(backupDir, { recursive: true });
    const file = path.join(backupDir, `dev-before-checks-${Date.now()}.db`);
    db.exec(`vacuum into '${file.replaceAll("'", "''")}'`);
    for (const t of pending) checks.migrate(t);
    console.log(`dev: чек-листы перенесены у задач: ${pending.length}, снимок ${file}`);
  }

  const links = openLinks(db, { tx, taskFull });

  const logRoute = devLogRoutes({
    db,
    getTask,
    getDoc,
    noteOut,
    docOut,
    limits: LIMITS,
    checkTexts: (t) => checks.view(t).checklist.map((c) => c.text),
  });

  /** Порядок очереди воркера: панель на сайте пересортировывает, воркер забирает по списку */
  function reorderQueue(b) {
    rejectUnknown(b, ['ids', 'by']);
    const ids = b.ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > 200 || !ids.every(Number.isInteger))
      throw bad('ids — номера задач по порядку очереди');
    if (new Set(ids).size !== ids.length) throw bad('ids — без повторов');
    const rows = ids.map(getTask);
    const outside = rows.find((t) => t.status !== 'queued');
    if (outside) throw new HttpError(409, `Задача #${outside.id} не в очереди (${outside.status})`);
    const queuedCount = db.prepare(`select count(*) c from tasks where status = 'queued'`).get().c;
    if (queuedCount !== ids.length)
      throw new HttpError(409, `В очереди ${queuedCount} задач, а в списке ${ids.length} — нужен полный порядок`);
    // Порядок не должен нарушать зависимости: предшественник (blocks) должен быть done или стоять ранее в списке
    const pos = new Map();
    ids.forEach((id, i) => pos.set(id, i));
    for (const id of ids) {
      const preds = db.prepare("select source from links where target = ? and kind = 'blocks'").all(`#${id}`);
      for (const { source } of preds) {
        const predId = Number(source.slice(1));
        const pred = q.task.get(predId);
        if (!pred) continue;
        if (pred.status === 'done') continue;
        const ppos = pos.get(predId);
        if (ppos === undefined || ppos >= pos.get(id))
          throw new HttpError(
            409,
            `Задача #${predId} «${pred.title}» должна быть выполнена до #${id}, но стоит после или не в очереди`,
          );
      }
    }
    const now = Date.now();
    tx(() => {
      // Позиция — время постановки: чем раньше в списке, тем раньше штамп, новые в очереди встают в конец
      ids.forEach((id, i) =>
        db
          .prepare('update tasks set queued_at = ?, updated_at = ?, rev = rev + 1 where id = ?')
          .run(now - (ids.length - i), now, id),
      );
    });
    return ids.map((id) => taskView(getTask(id)));
  }

  // ---------------------------------------------------------------- маршруты /dev/…

  /**
   * Запрос к /dev: [статус, тело]. who — { name, role, via: 'key' | 'site' }; автор — body.by (ник агента или сайта),
   * иначе имя ключа.
   */
  async function route(method, parts, params, body, who) {
    if (
      parts[0] === 'tasks' &&
      ['authority-verified-consume-receipt', 'authority-verified-closure-receipt'].includes(parts[2])
    ) {
      if (!authorityReceiptPrincipal) throw new HttpError(404, 'Маршрут не найден');
      if (who?.via !== 'key' || who.role !== 'authority' || who.id !== authorityReceiptPrincipal)
        throw new HttpError(403, 'Нужен отдельный ключ чтения квитанций');
      if (
        method !== 'POST' ||
        parts.length !== 3 ||
        params.size ||
        !/^[1-9]\d*$/.test(parts[1]) ||
        !Number.isSafeInteger(Number(parts[1]))
      )
        throw new HttpError(400, 'Неверный запрос проверки квитанции');
      if (parts[2] === 'authority-verified-closure-receipt') {
        if (!body || Object.keys(body).sort().join(',') !== 'completionId,kind,request,schema')
          throw new HttpError(400, 'Неверный запрос исторического завершения');
        return [
          200,
          body.kind === 'never-admitted'
            ? readNeverAdmitted(db, Number(parts[1]), body, who)
            : readAuthorityClosureReceipt(
                db,
                Number(parts[1]),
                body.kind,
                { schema: body.schema, request: body.request, completionId: body.completionId },
                who,
              ),
        ];
      }
      return [200, verifiedConsumeReceipt(db, Number(parts[1]), body, who.id)];
    }
    if (parts[0] === 'tasks' && parts[2] === 'authority-consume-receipt') {
      if (!authorityReceiptPrincipal) throw new HttpError(404, 'Маршрут не найден');
      if (who?.via !== 'key' || who.role !== 'authority' || who.id !== authorityReceiptPrincipal)
        throw new HttpError(403, 'Нужен отдельный ключ чтения квитанций');
      const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
      if (
        method !== 'GET' ||
        parts.length !== 3 ||
        !/^[1-9]\d*$/.test(parts[1]) ||
        !Number.isSafeInteger(Number(parts[1])) ||
        [...params].length !== 2 ||
        params.getAll('claimIdentity').length !== 1 ||
        params.getAll('invocation').length !== 1 ||
        !uuid.test(params.get('claimIdentity')) ||
        !uuid.test(params.get('invocation'))
      )
        throw new HttpError(400, 'Нужны точные идентичности квитанции');
      return [
        200,
        readAuthorityConsumeReceipt(
          db,
          Number(parts[1]),
          params.get('claimIdentity'),
          params.get('invocation'),
          who.id,
        ),
      ];
    }
    if (who?.role === 'authority' || (authorityReceiptPrincipal && who?.id === authorityReceiptPrincipal))
      throw new HttpError(403, 'Ключ предназначен только для чтения квитанции');
    legacy?.check(method, parts, who);
    if (
      pair &&
      who?.id === admissionPrincipal &&
      !(
        method === 'POST' &&
        parts.length === 3 &&
        parts[0] === 'tasks' &&
        ['start-admitted', 'admitted-receipt'].includes(parts[2]) &&
        ![...params].length
      )
    )
      throw new HttpError(403, 'Только адресный допуск');
    if (
      pair &&
      who?.id === pair.controller &&
      method === 'GET' &&
      !(parts.length === 2 && parts[0] === 'worker' && parts[1] === 'reconciliation-capability') &&
      !(
        parts.length === 3 &&
        parts[0] === 'tasks' &&
        ['reconciliation-fence', 'reconcile-receipt', 'reconciliation-control'].includes(parts[2])
      )
    )
      throw new HttpError(403, 'Только сверка попытки');
    if (
      pair &&
      who?.id === pair.controller &&
      method !== 'GET' &&
      !(
        method === 'POST' &&
        parts.length === 3 &&
        parts[0] === 'tasks' &&
        [
          'reconcile-launch',
          'reconciliation-evidence',
          'reconciliation-stop-evidence',
          'reconciliation-no-start',
          'reconciliation-report',
          'reconciliation-check-signed',
          'reconciliation-accepted-recovery',
          'reconciliation-arm',
          'reconciliation-revoke',
          'reconcile-attempt-ordered',
        ].includes(parts[2])
      )
    )
      throw new HttpError(403, 'Только управление допущенной попыткой');
    const b = body ?? {};
    if (parts[0] === 'daily-reports') {
      if (!who) throw new HttpError(401, 'Нужен вход в Dev');
      if (parts.length === 1 && method === 'POST') {
        const scoped = who.via === 'daily-report-key' && who.role === DAILY_REPORT_WRITER;
        const admin = who.via === 'key' && isExecutorControlAdmin(who);
        if (!scoped && !admin) throw new HttpError(403, 'Нужен служебный ключ сводок или ключ администратора');
        const fields = inputFields(b);
        const { report, existed } = dailyStore().put(fields, who.name);
        return [existed ? 200 : 201, { report: { id: report.id }, existed }];
      }
      if (!isExecutorControlAdmin(who)) throw new HttpError(403, 'Сводки доступны оператору');
      if (parts.length === 1 && method === 'GET') {
        const limit = params.get('limit') ? Number(params.get('limit')) : undefined;
        return [200, { reports: dailyStore().list({ limit }).map(summarizeDailyReport) }];
      }
      const [, id] = parts;
      if (parts.length === 2 && /^[A-Za-z0-9]{20}$/.test(id) && method === 'GET')
        return [200, { report: describeDailyReport(dailyStore().getById(id), (taskId) => q.task.get(taskId)) }];
      throw new HttpError(404, 'Нет такого адреса');
    }
    const by = typeof b.by === 'string' && b.by.trim().length >= 2 && b.by.length <= 24 ? b.by.trim() : who.name;
    const [res, id, sub] = parts;
    if (res === 'tasks' && sub === 'reconciliation-check') {
      if (!approveCheck || method !== 'POST' || parts.length !== 3 || [...params].length)
        throw new HttpError(404, 'Нет такого адреса');
      rejectUnknown(b, ['scope', 'signature', 'operatorSignature']);
      return [200, approveCheck(who, id, b)];
    }
    const reconciliationRoute =
      (res === 'worker' && id === 'reconciliation-capability') ||
      (res === 'tasks' &&
        [
          'reconcile-start',
          'reconcile-start-ordered',
          'reconcile-start-exclusive',
          'reconcile-launch',
          'reconciliation-evidence',
          'reconciliation-stop-evidence',
          'reconciliation-no-start',
          'reconciliation-report',
          'reconciliation-check-signed',
          'reconciliation-accepted-recovery',
          'reconciliation-fence',
          'reconcile-attempt',
          'reconcile-attempt-ordered',
          'reconcile-receipt',
          'reconciliation-arm',
          'reconciliation-revoke',
          'reconciliation-control',
        ].includes(sub));
    if (reconciliationRoute) return routeAttemptReconciliation(method, parts, params, b, who);

    const linked = links.route(method, res, params, b, by);
    if (linked) return linked;

    const logged = logRoute(method, parts, params, body);
    if (logged) return logged;

    /** Снимок воркера: публикует он сам ключом admin/worker (вход сайта и ключ игрока писать не могут), читают все */
    if (res === 'worker' && !id) {
      if (method === 'PUT') {
        if (!isWorkerKey(who))
          throw new HttpError(403, 'Снимок публикует воркер ключом администратора или исполнителя (admin/worker)');
        return [200, { worker: legacy ? legacy.publish(b, who, workerSnapshot) : workerSnapshot.put(b, who) }];
      }
      if (method === 'GET') return [200, { worker: workerSnapshot.get() }];
    }

    if (res === 'worker' && id === 'executors') {
      if (method !== 'POST' || parts.length !== 4) throw new HttpError(404, 'Нет такого адреса');
      if (!isExecutorControlAdmin(who)) throw new HttpError(403, 'Нужен администратор для управления исполнителем');
      if (body != null) throw new HttpError(400, 'Тело команды должно быть пустым');
      return [200, await relayExecutorControl(sub, parts[3])];
    }

    /** Пауза/возобновление воркера: прокси к его loopback API. Достаточно валидного ключа сервера сборки
     * (который сам по себе открывает дев-раздел — без него туда и не попасть). Ответ — worker.status() */
    if (res === 'worker' && (id === 'pause' || id === 'resume') && !sub && method === 'POST') {
      return [200, await workerControl(id)];
    }

    /**
     * Ручная постановка задания обновления Open Code CLI (dev #611): прокси к loopback API воркера
     * (POST /admin/opencode-update). Тело — {version?, force?}; ответ — JSON воркера (статус, jobId, команда владельца).
     * Работает и при выключенном автообновлении: force=true ставит задание в очередь вручную.
     * Достаточно валидного ключа сервера сборки.
     */
    if (res === 'worker' && id === 'opencode-update' && !sub && method === 'POST') {
      return [200, await workerOpencodeUpdate(b)];
    }

    /**
     * Статус техработ: поставить/снять «Тех работы» или «Обновление» даже во время ребута воркера,
     * когда снимок не публикуется. Достаточно валидного ключа сервера сборки.
     */
    if (res === 'worker' && id === 'maintenance' && !sub && method === 'PUT') {
      return [200, await workerSnapshot.putMaintenance(b, who)];
    }

    /** Статистика моделей из снимка воркера: GET /dev/stats */
    if (res === 'stats' && !id && !sub && method === 'GET') {
      const snap = workerSnapshot.get();
      return [200, { stats: snap?.stats ?? [] }];
    }

    /** Статистика одной модели: GET /dev/stats/models/:key (#672). Ключ модели — id из снимка воркера. */
    if (res === 'stats' && id === 'models' && sub && !sub.includes('/') && method === 'GET') {
      const snap = workerSnapshot.get();
      const stat = (snap?.stats ?? []).find((s) => s.model === sub);
      return [200, { model: sub, stat: stat ?? null }];
    }

    if (res === 'queue' && !id && method === 'POST') return [200, { tasks: reorderQueue(b) }];

    if (res === 'tasks') {
      if (!id && method === 'GET') {
        const want = (k) => params.get(k)?.split(',').filter(Boolean);
        const status = want('status');
        const kind = want('kind');
        const area = want('area');
        const assignee = params.get('assignee')?.toLowerCase();
        const words = (params.get('q') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
        const byQueue = params.get('order') === 'queue';
        let list = q.list.all();
        if (status) list = list.filter((t) => status.includes(t.status));
        // Только точный запрос зарегистрированного публикатора, не обычный список задач или панель.
        if (params.has('ocwQueuePoll') && scopedReconciliation?.ordinaryPublisher(who)) {
          if (
            [...params].length !== 3 ||
            !['ocwQueuePoll', 'status', 'order'].every((key) => params.getAll(key).length === 1) ||
            params.get('ocwQueuePoll') !== '1' ||
            params.get('status') !== 'queued' ||
            params.get('order') !== 'queue'
          )
            throw bad('Не подтверждён запрос очереди исполнителя');
          // Даже после истечения срока карточка остаётся зарезервированной до явной сверки.
          list = list.filter((t) => !scopedReconciliation.reserved(t.id));
        }
        if (kind) list = list.filter((t) => kind.includes(t.kind));
        if (area) list = list.filter((t) => area.includes(t.area));
        if (assignee)
          list = list.filter((t) => (assignee === '-' ? !t.assignee : t.assignee?.toLowerCase() === assignee));
        if (words.length)
          list = list.filter((t) => {
            const hay = `#${t.id} ${t.title} ${t.body} ${t.branch ?? ''}`.toLowerCase();
            return words.every((w) => hay.includes(w));
          });
        if (byQueue)
          list = list.sort(
            (x, y) =>
              (x.queued_at ?? Number.MAX_SAFE_INTEGER) - (y.queued_at ?? Number.MAX_SAFE_INTEGER) || x.id - y.id,
          );
        return [200, { tasks: list.map(taskView) }];
      }
      if (!id && method === 'POST') {
        rejectUnknown(b, TASK_WRITE);
        const tid = createTask(b, by);
        return [201, taskFull(tid, 20)];
      }
      if (id && !sub && method === 'GET') return [200, taskFull(id, Math.min(500, Number(params.get('notes')) || 50))];
      if (id && !sub && method === 'PATCH') {
        rejectUnknown(b, [...TASK_WRITE, 'baseRev', 'noteKind'], CHECK_HINT);
        if (b.status === 'dropped') {
          const cancelled = cancelHeldWorkerTask({ db, tx, getTask, checkRev, addNote: q.addNote }, id, b, who);
          if (cancelled !== null) return [200, taskFull(cancelled, 20)];
        }
        return [200, taskFull(updateTask(id, b, by), 20)];
      }
      if (id && sub === 'checks' && method === 'POST') {
        if (
          db.prepare("select 1 from sqlite_master where type='table' and name='engineering_registration'").get() &&
          db.prepare("select 1 from engineering_registration where task_id=? and state<>'released'").get(Number(id))
        )
          throw new HttpError(409, 'Dynamic engineering reserved');
        const t = getTask(id);
        const note = text(b.note, 'note', LIMITS.note);
        const applied = tx(() => {
          const r = checks.apply(t, b, by);
          if (note) q.addNote.run(t.id, by, 'note', note, Date.now());
          return r;
        });
        return [200, { ...taskFull(t.id, 20), applied }];
      }
      if (id && ['start-admitted', 'admitted-receipt'].includes(sub) && method === 'POST' && parts.length === 3) {
        if (scopedReconciliation?.reserved(Number(id))) throw new HttpError(409, 'Задача зарезервирована для сверки');
        return [
          200,
          admittedStart(
            {
              db,
              tx,
              getTask,
              readStartReceipt,
              blockedReasonFor,
              checks,
              setStatus,
              q,
              isWorker,
              principal: admissionPrincipal,
              pair,
              launch,
              exclusive: ordinaryLaunchControl === true,
              signed: Boolean(evidence),
              verifyAdmissionExclusion,
              enroll: allowEnrollment(who) ? attemptReconciliation?.orderedControl?.enroll : undefined,
            },
            id,
            b,
            who,
            sub === 'admitted-receipt',
          ),
        ];
      }
      if (id && sub === 'start-receipt' && method === 'GET')
        return [200, readStartReceipt(id, params.get('claimIdentity'), who)];
      if (id && sub === 'start' && method === 'POST') return [200, taskFull(startTask(id, b, by, who), 20)];
      if (id && sub === 'prepare' && method === 'POST') return [200, prepareDependencies(id, b, by, who)];
      if (id && sub === 'finish' && method === 'POST') return [200, taskFull(finishTask(id, b, by), 20)];
      /** Вернуть задачу в очередь воркера после сбоя: из любого состояния (кроме уже в очереди) */
      if (id && sub === 'requeue' && method === 'POST') {
        const t = getTask(id);
        if (!t.worker_may_take) throw new HttpError(409, 'Воркеру запрещено брать задачу');
        if (t.status === 'queued') throw new HttpError(409, `Задача #${t.id} уже в очереди`);
        rejectUnknown(b, ['by']);
        const now = Date.now();
        tx(() => {
          const br = blockedReasonFor(t.id);
          if (br) throw new HttpError(409, br, { blockedReason: br });
          q.addNote.run(t.id, by, 'status', `${t.status} → queued`, now);
          db.prepare(
            `update tasks set status = 'queued', assignee = ?, queued_at = ?, queue_generation = queue_generation + 1, done_at = null, updated_at = ?, rev = rev + 1 where id = ?`,
          ).run(workerNick, now, now, t.id);
        });
        return [200, taskFull(t.id, 20)];
      }
      /** Атомарный claim: взять задачу в работу с lease/fencing token claimId (два воркера не получают право одновременно). */
      if (id && sub === 'claim' && method === 'POST') {
        if (scopedReconciliation?.reserved(Number(id)))
          throw new HttpError(409, 'Задача зарезервирована для отдельной сверки');
        if (!isWorkerKey(who))
          throw new HttpError(403, 'Claim требует ключ администратора или исполнителя (admin/worker)');
        rejectUnknown(b, ['claimId', 'claimTtl', 'by', 'baseRev', 'idempotencyKey']);
        const t = getTask(id);
        const CLOSED_FOR_CLAIM = new Set(['done', 'dropped']);
        if (CLOSED_FOR_CLAIM.has(t.status))
          throw new HttpError(409, `Задача #${t.id} закрыта (${t.status}) — claim недопустим`);
        if (t.status === 'doing' || t.status === 'claimed')
          throw new HttpError(403, `Задача #${t.id} уже удерживается другим claim-холдером`);
        if (!t.worker_may_take) throw new HttpError(409, `Воркеру запрещено брать #${t.id}`);
        if (b.baseRev !== undefined) checkRev(t, b.baseRev, `Задача #${t.id}`);
        if (t.assignee && t.assignee.toLowerCase() !== by.toLowerCase())
          throw new HttpError(403, `Задача #${t.id} адресована ${t.assignee}`);
        const claimId = b.claimId || `claim-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const claimTtl = Number(b.claimTtl) || 600000;
        if (!Number.isInteger(claimTtl) || claimTtl <= 0)
          throw new HttpError(400, 'claimTtl должен быть положительным целым числом мс');
        const now = Date.now();
        return tx(() => {
          const cur = getTask(id);
          launch.available(cur.id);
          if (cur.status === 'doing' || cur.status === 'claimed')
            throw new HttpError(403, `Задача #${cur.id} уже удерживается другим claim-холдером`);
          if (b.baseRev !== undefined && cur.rev !== t.rev)
            throw new HttpError(409, `Задача #${cur.id} изменилась после чтения`);
          db.prepare(
            `update tasks set status = 'doing', assignee = ?, claim_id = ?, claim_ttl = ?, claim_expires_at = ?, updated_at = ?, rev = rev + 1 where id = ?`,
          ).run(by, claimId, claimTtl, now + claimTtl, now, t.id);
          q.addNote.run(t.id, by, 'system', `claim задачи: claimId=${claimId}, ttl=${claimTtl}мс`, now);
          return [201, taskFull(t.id, 20)];
        });
      }
      /** Heartbeat: продлить аренду claim только у текущего claim-холдера. */
      if (id && sub === 'heartbeat' && method === 'POST') {
        if (!isWorkerKey(who))
          throw new HttpError(403, 'Heartbeat требует ключ администратора или исполнителя (admin/worker)');
        if (!b.claimId) throw new HttpError(400, 'Нужен claimId');
        rejectUnknown(b, ['claimId', 'claimTtl', 'by', 'baseRev', 'idempotencyKey']);
        const t = getTask(id);
        if (t.status !== 'doing' && t.status !== 'claimed')
          throw new HttpError(409, `Heartbeat из состояния ${t.status} недопустим`);
        if (t.claim_id !== b.claimId)
          throw new HttpError(403, 'INSUFFICIENT_RIGHTS: задача удерживается другим claim-холдером или аренда истекла');
        if (b.baseRev !== undefined) checkRev(t, b.baseRev, `Задача #${t.id}`);
        const claimTtl = Number(b.claimTtl) || Number(t.claim_ttl) || 600000;
        if (!Number.isInteger(claimTtl) || claimTtl <= 0)
          throw new HttpError(400, 'claimTtl должен быть положительным целым числом мс');
        const now = Date.now();
        return tx(() => {
          const cur = getTask(id);
          if (cur.claim_id !== b.claimId)
            throw new HttpError(403, 'INSUFFICIENT_RIGHTS: аренда claim истекла или task изменилась');
          db.prepare(
            `update tasks set status = 'doing', claim_ttl = ?, claim_expires_at = ?, updated_at = ?, rev = rev + 1 where id = ?`,
          ).run(claimTtl, now + claimTtl, now, t.id);
          q.addNote.run(
            t.id,
            by,
            'system',
            `heartbeat задачи: аренда продлена (claimId=${b.claimId}, ttl=${claimTtl}мс)`,
            now,
          );
          return [200, taskFull(t.id, 20)];
        });
      }
      /** Release: освободить задачу из claim только у текущего claim-холдера. */
      if (id && sub === 'release' && method === 'POST') {
        if (!isWorkerKey(who))
          throw new HttpError(403, 'Release требует ключ администратора или исполнителя (admin/worker)');
        if (!b.claimId) throw new HttpError(400, 'Нужен claimId');
        rejectUnknown(b, ['claimId', 'by', 'baseRev', 'idempotencyKey']);
        const t = getTask(id);
        if (t.status !== 'doing' && t.status !== 'claimed')
          throw new HttpError(409, `Release из состояния ${t.status} недопустим`);
        if (t.claim_id !== b.claimId)
          throw new HttpError(403, 'INSUFFICIENT_RIGHTS: только claim-холдер может освободить задачу');
        if (b.baseRev !== undefined) checkRev(t, b.baseRev, `Задача #${t.id}`);
        const now = Date.now();
        return tx(() => {
          const cur = getTask(id);
          if (cur.claim_id !== b.claimId) throw new HttpError(403, 'INSUFFICIENT_RIGHTS: аренда claim истекла');
          db.prepare(
            `update tasks set status = 'todo', claim_id = null, claim_ttl = null, claim_expires_at = null, assignee = null, updated_at = ?, rev = rev + 1 where id = ?`,
          ).run(now, t.id);
          q.addNote.run(t.id, by, 'system', `release задачи: освобождена из claim (claimId=${b.claimId})`, now);
          return [200, taskFull(t.id, 20)];
        });
      }
      if (id && !sub && method === 'DELETE') {
        const cur = getTask(id);
        checkRev(cur, Number(params.get('baseRev')), `Задача #${cur.id}`);
        db.prepare('delete from tasks where id = ?').run(cur.id);
        files.sweep();
        console.log(`− dev #${cur.id} «${cur.title}» — ${by}`);
        return [200, { ok: true }];
      }
      if (id && sub === 'notes' && method === 'POST') {
        const t = getTask(id);
        const note = text(b.text, 'text', LIMITS.note, { required: true });
        const now = Date.now();
        const item = links.itemRef(b.item, t.id);
        tx(() => {
          const r = q.addNote.run(t.id, by, b.kind === 'report' ? 'report' : 'note', note, now);
          links.attach(`note:${r.lastInsertRowid}`, item, by);
          db.prepare('update tasks set updated_at = ? where id = ?').run(now, t.id);
        });
        return [201, taskFull(t.id, 20)];
      }
    }

    if (res === 'docs') {
      if (!id && method === 'POST') {
        const item = links.itemRef(b.item, Number.isInteger(b.task) ? b.task : null);
        const did = tx(() => {
          const d = createDoc(b, by);
          links.attach(`doc:${d}`, item, by);
          return d;
        });
        return [201, { doc: docOut(getDoc(did), true) }];
      }
      if (id && method === 'GET') return [200, { doc: docOut(getDoc(id), true) }];
      if (id && method === 'PATCH') {
        const item = links.itemRef(b.item, Number.isInteger(b.task) ? b.task : getDoc(id).task_id);
        tx(() => {
          updateDoc(id, b);
          links.attach(`doc:${id}`, item, by);
        });
        return [200, { doc: docOut(getDoc(id), true) }];
      }
      if (id && method === 'DELETE') {
        const cur = getDoc(id);
        checkRev(cur, Number(params.get('baseRev')), `Страница плана ${cur.id}`);
        db.prepare('delete from docs where id = ?').run(cur.id);
        return [200, { ok: true }];
      }
    }

    /** Сброс истёкших аренд claim (lazy expiration) — для внешнего адаптера TFC и смены backend. */
    if (res === 'claims' && id === 'expire' && method === 'POST') {
      if (!isWorkerKey(who))
        throw new HttpError(403, 'Сброс истёкших claim требует ключ администратора или исполнителя (admin/worker)');
      const now = Date.now();
      const results = [];
      tx(() => {
        const expired = db
          .prepare(
            `select id, rev, claim_id, assignee from tasks
          where status in ('doing','claimed') and claim_id <> '' and assignee <> ''
          and claim_expires_at < ?`,
          )
          .all(now);
        const release = db.prepare(`update tasks set status = 'todo', claim_id = null, claim_ttl = null,
          claim_expires_at = null, assignee = null, updated_at = ?, rev = rev + 1
          where id = ? and rev = ? and claim_id = ? and assignee = ?
          and status in ('doing','claimed') and claim_expires_at < ?`);
        for (const row of expired) {
          if (!release.run(now, row.id, row.rev, row.claim_id, row.assignee, now).changes) continue;
          q.addNote.run(row.id, who.name, 'system', `Истекла аренда задачи (исполнитель ${row.assignee})`, now);
          results.push({ id: row.id, claimId: row.claim_id, claimHolder: row.assignee });
        }
      });
      return [200, { claims: results }];
    }

    if (res === 'meta' && method === 'GET') return [200, { kinds: KINDS, areas: AREAS, statuses: STATUSES }];

    if (res === 'import' && method === 'POST') {
      if (who.role !== 'admin') throw new HttpError(403, 'Перенос — только ключом администратора');
      const r = importLegacy(b);
      console.log(`+ dev перенос: задач ${r.tasks}, планов ${r.docs}, пропущено ${r.skipped} — ${who.name}`);
      return [200, r];
    }

    throw new HttpError(404, 'Нет такого адреса');
  }

  return {
    queueCommand(command, policy) {
      return executeQueueCommand(command, policy, {
        db,
        tx,
        getTask,
        launch,
        scopedReconciliation: {
          reserved: (id) =>
            Boolean(
              scopedReconciliation?.reserved(id) ||
              (db.prepare("select 1 from sqlite_master where type='table' and name='engineering_registration'").get() &&
                db.prepare("select 1 from engineering_registration where task_id=? and state<>'released'").get(id)),
            ),
        },
        updateTask,
        reorderQueue,
        isWorker,
        addNote: q.addNote,
      });
    },
    async route(...args) {
      try {
        return await route(...args);
      } catch (error) {
        if (error.code === 'ERR_SQLITE_ERROR' && ['OCW_ACTIVE_LAUNCH', 'OCW_REGISTRATION_HELD', 'OCW_CANCEL_FENCED'].includes(error.message))
          throw new HttpError(409, 'Запуск уже зарезервирован или не подтверждён');
        throw error;
      }
    },
    attemptReconciliation,
    files,
    sessions,
    getTask,
    close: () => {
      dailyReports?.close();
      db.close();
    },
  };
}
