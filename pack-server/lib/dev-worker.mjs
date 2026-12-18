/**
 * Живой снимок воркера (dev #491): воркер сам публикует своё состояние (PUT /dev/worker) — сайт ходит
 * на сервер сборки, к воркеру напрямую доступа нет. Хранение — одна строка в dev.db: историю попыток
 * и размер ждущих записей режет сам воркер, сервер всё равно не доверяет размерам и форме. Публикация —
 * только ключом роли admin/worker (isWorkerKey); читают как обычные /dev-данные.
 */
import http from 'node:http';
import { HttpError } from './util.mjs';

const SCHEMA = `create table if not exists worker_snapshot (
  id integer primary key check (id = 1),
  data text not null,
  author text not null,
  updated_at integer not null,
  maintenance text
);`;

const bad = (msg) => new HttpError(400, msg);
/** Воркер приходит на сервер сборки ключом: снимок и канал — роли admin и worker (вход сайта и игрок — нет) */
export const isWorkerKey = (who) => who.via === 'key' && (who.role === 'admin' || who.role === 'worker');

/**
 * Ручная постановка задания обновления Open Code CLI (dev #611): прокси к API управления воркером
 * (POST /admin/opencode-update). Адрес и порт воркера — WORKER_CONTROL_HOST и WORKER_CONTROL_PORT в
 * окружении сервера сборки; по умолчанию 127.0.0.1:8790 (воркер на той же машине).
 * Тело — {version?, force?}: версия (или пусто — целевая из конфигурации
 * воркера) и «поставить даже при выключенном автообновлении». Ответ воркера — JSON: статус, jobId,
 * команда владельца установки (npm install требует root). Токен — WORKER_CONTROL_TOKEN в окружении
 * сервера сборки; не задан — 503.
 */
export function workerOpencodeUpdate(body = {}) {
  const token = process.env.WORKER_CONTROL_TOKEN;
  if (!token)
    throw new HttpError(503, 'WORKER_CONTROL_TOKEN не задан на сервере сборки — обновление Open Code CLI недоступно');
  const host = process.env.WORKER_CONTROL_HOST || '127.0.0.1';
  const port = Number(process.env.WORKER_CONTROL_PORT || 8790);
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  if (payload.version != null && typeof payload.version !== 'string')
    throw new HttpError(400, 'version — непустая строка (например, 2.1.4) или тег latest');
  if (payload.force != null && typeof payload.force !== 'boolean') throw new HttpError(400, 'force — true или false');
  const data = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port,
        path: '/admin/opencode-update',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
        },
        timeout: 10_000,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
          if (raw.length > 1_000_000) req.destroy(new Error('ответ воркера слишком большой'));
        });
        res.on('end', () => {
          let out = null;
          try {
            out = raw ? JSON.parse(raw) : null;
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
    req.end(data);
  });
}
const EXECUTOR_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const executorAction = (action) => action === 'pause' || action === 'resume';
export const isExecutorControlAdmin = (who) =>
  who.role === 'admin' && (who.via === 'key' || (who.via === 'site' && who.player === true));

/** Detect namespace before WHATWG URL can erase dot segments or translate backslashes. */
export function isExecutorControlNamespace(raw, pathname) {
  return [raw.split('?')[0], pathname].some((candidate) => {
    const prefix = [];
    for (const rawPart of candidate.split(/[\\/]/)) {
      let part = rawPart;
      try {
        part = decodeURIComponent(rawPart);
      } catch {
        // Canonical route parsing will reject malformed IDs and actions.
      }
      if (!part || part === '.') continue;
      if (part === '..') prefix.pop();
      else prefix.push(part);
      if (prefix.length === 3 && prefix[0] === 'dev' && prefix[1] === 'worker' && prefix[2] === 'executors')
        return true;
    }
    return false;
  });
}

/** Only an empty request body is accepted; the upstream target is synthesized, never forwarded. */
export function parseExecutorControl(req) {
  const match = /^\/dev\/worker\/executors\/([^/]+)\/([^/]+)$/.exec(req.url ?? '');
  if (!match || !executorAction(match[2]) || req.method !== 'POST') throw new HttpError(404, 'Нет такого адреса');
  if (!EXECUTOR_ID.test(match[1])) throw bad('Некорректный ID исполнителя');
  if (req.headers['transfer-encoding'] || (req.headers['content-length'] ?? '0') !== '0')
    throw bad('Тело команды должно быть пустым');
  return [match[1], match[2]];
}

export function relayExecutorControl(id, action) {
  if (!EXECUTOR_ID.test(id) || !executorAction(action)) throw bad('Некорректная команда исполнителя');
  const token = process.env.WORKER_CONTROL_TOKEN;
  const unavailable = () => new HttpError(503, 'Управление исполнителем недоступно');
  const port = Number(process.env.WORKER_CONTROL_PORT || 8790);
  if (!token || /[^\x21-\x7e]/.test(token) || !Number.isInteger(port) || port < 1 || port > 65_535) throw unavailable();
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: process.env.WORKER_CONTROL_HOST || '127.0.0.1',
        port,
        path: `/executors/${id}/${action}`,
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Length': 0 },
        timeout: 10_000,
      },
      (res) => {
        let bytes = 0;
        const chunks = [];
        res.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > 16_384) return req.destroy(new Error('worker response too large'));
          chunks.push(chunk);
        });
        res.on('error', () => reject(unavailable()));
        res.on('end', () => {
          if (res.statusCode === 404) return reject(new HttpError(404, 'Исполнитель не найден или команда недоступна'));
          if (res.statusCode === 409)
            return reject(new HttpError(409, 'Команда несовместима с состоянием исполнителя'));
          if (res.statusCode !== 200) return reject(unavailable());
          try {
            const out = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (out?.executorId === id && out.paused === (action === 'pause'))
              return resolve({ ok: true, executorId: id, paused: out.paused });
          } catch {
            // Never disclose worker response details.
          }
          return reject(unavailable());
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('worker control timeout')));
    req.on('error', () => reject(unavailable()));
    req.end();
  });
}

// У старых снимков нет метаданных переноса; не превращаем частичный ответ в доступную команду.
function stripIncompleteQueueAssignments(waiting) {
  for (const row of waiting ?? []) {
    if (!Object.hasOwn(row, 'requestedExecutorId') && !Object.hasOwn(row, 'queueAssignmentRev')) continue;
    if (
      ['shared', 'main', 'freellmapi'].includes(row.requestedExecutorId) &&
      Number.isSafeInteger(row.queueGeneration) &&
      row.queueGeneration > 0 &&
      Number.isSafeInteger(row.queueAssignmentRev) &&
      row.queueAssignmentRev >= 0
    )
      continue;
    delete row.requestedExecutorId;
    delete row.queueGeneration;
    delete row.queueAssignmentRev;
  }
}

const MAX_STRING = 2000;
const MAX_ARRAY = 100;
const MAX_TOTAL = 256 * 1024;

/** Статусы техработ, которые может поставить админ даже во время ребута воркера. */
export const MAINTENANCE_STATUSES = new Set(['maintenance', 'update']);

/** Проверка значения статуса техработ. */
function maintenanceStatus(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw bad('maintenance.status — строка');
  if (!MAINTENANCE_STATUSES.has(value)) throw bad(`maintenance.status — ${[...MAINTENANCE_STATUSES].join(', ')}`);
  return value;
}

/** Строки — короче, массивы — короче, глубина — мельче; неизвестные формы не пролезают */
function limited(value, depth = 0) {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.slice(0, MAX_STRING);
  if (depth >= 5) return undefined;
  if (Array.isArray(value)) return value.slice(0, MAX_ARRAY).map((v) => limited(v, depth + 1) ?? null);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 40)) {
      const item = limited(v, depth + 1);
      if (item !== undefined) out[k.slice(0, 40)] = item;
    }
    return out;
  }
  return undefined;
}

// An executor run is the shape of top-level current, nested in a bounded ID map.
function limitedExecutorRuns(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return limited(value, 1);
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, 40)
      .filter(([id]) => EXECUTOR_ID.test(id))
      .map(([id, run]) => {
        const bounded = limited(run, 1);
        // A plan has a nested steps[] shape; keep its step records, not arbitrary deeper run fields.
        const progress = bounded?.progress;
        if (progress && Object.hasOwn(progress, 'plan')) progress.plan = limited(run.progress.plan, 2);
        return [id, bounded];
      })
      .filter(([, run]) => run !== undefined),
  );
}

export function openWorkerSnapshot(db) {
  db.exec(SCHEMA);
  // Колонка техникиных работ добавляется в существующие базы без неё
  if (
    !db
      .prepare('pragma table_info(worker_snapshot)')
      .all()
      .some((c) => c.name === 'maintenance')
  )
    db.exec('alter table worker_snapshot add column maintenance text');
  // Private scope for pinned claims. Older snapshots or writes from a rolled-back
  // server have no corroborated key and receipt time; they cannot admit a new claim.
  const columns = db
    .prepare('pragma table_info(worker_snapshot)')
    .all()
    .map((column) => column.name);
  if (!columns.includes('claim_author_id')) db.exec('alter table worker_snapshot add column claim_author_id text');
  if (!columns.includes('claim_received_at'))
    db.exec('alter table worker_snapshot add column claim_received_at integer');
  const putRow = db.prepare(
    `insert into worker_snapshot (id, data, author, updated_at, claim_author_id, claim_received_at)
     values (1, ?, ?, ?, ?, ?)
     on conflict(id) do update set data = excluded.data, author = excluded.author, updated_at = excluded.updated_at,
       claim_author_id = excluded.claim_author_id, claim_received_at = excluded.claim_received_at`,
  );
  const getRow = db.prepare(
    'select data, author, updated_at, maintenance, claim_author_id, claim_received_at from worker_snapshot where id = 1',
  );

  function snapshotOut(row) {
    if (!row) return null;
    try {
      const snapshot = { ...JSON.parse(row.data), publishedAt: row.updated_at, publishedBy: row.author };
      snapshot.maintenance = row.maintenance ? JSON.parse(row.maintenance) : null;
      return snapshot;
    } catch {
      return null;
    }
  }
  /** GET /dev/worker — снимок с моментом публикации и статусом техработ; нет ни одного — null */
  const get = () => snapshotOut(getRow.get());

  return {
    /** PUT /dev/worker — тело воркера; who — ключ, которым пришёл воркер.
     * Поле техработ не трогается: оно устанавливается админом отдельно. */
    put(body, who, now = Date.now()) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Снимок — объект');
      const waiting = Array.isArray(body.waiting) ? body.waiting : [];
      const history = Array.isArray(body.history) ? body.history : [];
      // Записи без номера dev-задачи сайт разложить не сможет — их не храним
      const withDev = (list) =>
        list.filter((x) => x && typeof x === 'object' && Number.isInteger(x.devId) && x.devId > 0);
      const snapshot = limited({ ...body, waiting: withDev(waiting), history: withDev(history) });
      stripIncompleteQueueAssignments(snapshot.waiting);
      // Keep the existing top-level key limit and deepen only this map's run shape to match current.
      if (Object.hasOwn(snapshot, 'currentByExecutor'))
        snapshot.currentByExecutor = limitedExecutorRuns(body.currentByExecutor);
      if (Array.isArray(snapshot.instances)) {
        for (const run of snapshot.instances) {
          if (run && typeof run === 'object' && typeof run.paused !== 'boolean') delete run.paused;
        }
      }
      const json = JSON.stringify(snapshot);
      if (json.length > MAX_TOTAL) throw bad('Снимок слишком большой');
      putRow.run(json, who.name, now, who.id ?? null, now);
      return get();
    },
    /**
     * PUT /dev/worker/maintenance — установить или снять статус техработ.
     * Доступно админу и ключу воркера — даже когда воркер перезагружается
     * и не публикует снимок, статус техработ остаётся виден на сайте.
     */
    putMaintenance(body, who, now = Date.now()) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Техработы — объект');
      const status = maintenanceStatus(body.status);
      const note =
        body.note != null && typeof body.note !== 'string' ? bad('maintenance.note — строка') : (body.note ?? null);
      const maintenance = status ? JSON.stringify({ status, note, updatedAt: now, updatedBy: who.name }) : null;
      const mRow = db.prepare(
        `insert into worker_snapshot (id, data, author, updated_at, maintenance) values (1, '{}', '', ?, ?)
         on conflict(id) do update set maintenance = excluded.maintenance, updated_at = excluded.updated_at`,
      );
      mRow.run(now, maintenance);
      return get();
    },
    /** Internal only: maintenance cannot renew or validate an old publication. */
    getForExecutorAdmission(who, now) {
      const row = getRow.get();
      const received = row?.claim_received_at;
      if (
        !row ||
        typeof who.id !== 'string' ||
        !who.id ||
        row.claim_author_id !== who.id ||
        row.author !== who.name ||
        received !== row.updated_at ||
        !Number.isSafeInteger(received) ||
        received > now ||
        now - received >= 120_000
      )
        return null;
      return snapshotOut(row);
    },
    get,
  };
}
