/**
 * Хранилище состояния OCW сервера: <DATA_DIR>/dev.db (node:sqlite, без отдельной службы).
 * Таблицы: worker_snapshot (живой снимок воркера), worker_sessions (итоги попыток сессий).
 * OCW сервер — единственный writer этих объектов; pack server больше не пишет в них
 * (его /dev/* маршруты временно проксируются сюда через compatibility proxy).
 *
 * Перенос из pack-server dev.db: идемпотентный (повтор не дублирует записи),
 * с резервной копией pack-базы перед копированием.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from './util.mjs';

const { DatabaseSync } = await import('node:sqlite');

const SNAPSHOT_SCHEMA = `
create table if not exists worker_snapshot (
  id integer primary key check (id = 1),
  data text not null,
  author text not null,
  updated_at integer not null,
  maintenance text
);`;

const SESSIONS_SCHEMA = `
create table if not exists worker_sessions (
  dev_id integer not null,
  attempt text not null,
  number integer not null,
  started_at integer not null,
  finished_at integer not null,
  outcome text not null,
  events integer not null,
  bytes integer not null,
  truncated integer not null default 0,
  data text not null,
  usage text not null default '[]',
  uploaded_at integer not null,
  primary key (dev_id, attempt)
);`;

const META_SCHEMA = `
create table if not exists ocw_meta (
  key text primary key,
  value text not null
);`;

const MIGRATION_KEY = 'migrated_from_pack_at';

const OUTCOMES = new Set(['completed', 'failed', 'cancelled', 'timeout', 'idle', 'memory', 'start-failure']);
const MAX_TOTAL = 256 * 1024;
const MAX_STRING = 2000;
const MAX_ARRAY = 100;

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

const EXECUTOR_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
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

export function openStore(dataDir, { packDataDir } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'dev.db'));
  db.exec('pragma journal_mode = wal');
  db.exec('pragma foreign_keys = off');
  db.exec(SNAPSHOT_SCHEMA);
  db.exec(SESSIONS_SCHEMA);
  db.exec(META_SCHEMA);

  // -------- перенос из pack-server dev.db (идемпотентно, с备份) --------
  const already = db.prepare(`select value from ocw_meta where key = ?`).get(MIGRATION_KEY);
  if (packDataDir && !already) {
    migrateFromPack(db, packDataDir);
    db.prepare(`insert into ocw_meta (key, value) values (?, ?)`).run(MIGRATION_KEY, new Date().toISOString());
  }

  // -------- worker_snapshot (один writer: OCW сервер) --------
  const putSnapshotRow = db.prepare(
    `insert into worker_snapshot (id, data, author, updated_at) values (1, ?, ?, ?)
     on conflict(id) do update set data = excluded.data, author = excluded.author, updated_at = excluded.updated_at`,
  );
  const getSnapshotRow = db.prepare('select data, author, updated_at, maintenance from worker_snapshot where id = 1');

  const snapshot = {
    put(body, who, now = Date.now()) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Снимок — объект');
      const waiting = Array.isArray(body.waiting) ? body.waiting : [];
      const history = Array.isArray(body.history) ? body.history : [];
      const withDev = (list) =>
        list.filter((x) => x && typeof x === 'object' && Number.isInteger(x.devId) && x.devId > 0);
      const snap = limited({ ...body, waiting: withDev(waiting), history: withDev(history) });
      stripIncompleteQueueAssignments(snap.waiting);
      if (Object.hasOwn(snap, 'currentByExecutor'))
        snap.currentByExecutor = limitedExecutorRuns(body.currentByExecutor);
      // instances[] — реестр инстансов в живом снимке (статус, текущая задача, длина очереди).
      // Оptional: старые снимки без него читаются как есть (совместимость клиентов).
      if (body.instances !== undefined) {
        if (!Array.isArray(body.instances)) throw new HttpError(400, 'instances — массив');
        snap.instances = body.instances.map((inst) => {
          if (!inst || typeof inst !== 'object' || Array.isArray(inst))
            throw new HttpError(400, 'Каждый элемент instances — объект');
          const { id, name, role, provider, status, current, queueLen, paused } = inst;
          if (typeof id !== 'string' || !id) throw new HttpError(400, 'Инстанс instances[] нуждается в id');
          if (typeof name !== 'string' || !name) throw new HttpError(400, `Инстанс ${id}: нужно имя`);
          if (role !== 'primary' && role !== 'test') throw new HttpError(400, `Инстанс ${id}: роль primary или test`);
          if (typeof provider !== 'string' || !provider) throw new HttpError(400, `Инстанс ${id}: нужен провайдер`);
          if (status !== 'idle' && status !== 'busy' && status !== 'paused' && status !== 'offline')
            throw new HttpError(400, `Инстанс ${id}: недопустимый статус`);
          if (current !== null && current !== undefined && (typeof current !== 'object' || Array.isArray(current)))
            throw new HttpError(400, `Инстанс ${id}: current — объект или null`);
          if (!Number.isInteger(queueLen) || queueLen < 0)
            throw new HttpError(400, `Инстанс ${id}: queueLen — целое >= 0`);
          return {
            id,
            name,
            role,
            provider,
            status,
            current: current ?? null,
            queueLen,
            ...(typeof paused === 'boolean' && { paused }),
          };
        });
      }
      const json = JSON.stringify(snap);
      if (json.length > MAX_TOTAL) throw new HttpError(400, 'Снимок слишком большой');
      putSnapshotRow.run(json, who.name, now);
      return snapshot.get();
    },
    get() {
      const row = getSnapshotRow.get();
      if (!row) return null;
      try {
        const out = { ...JSON.parse(row.data), publishedAt: row.updated_at, publishedBy: row.author };
        out.maintenance = row.maintenance ? JSON.parse(row.maintenance) : null;
        return out;
      } catch {
        return null;
      }
    },
  };

  // -------- worker_sessions (один writer: OCW сервер) --------
  const putSessionRow = db.prepare(
    `insert into worker_sessions (dev_id, attempt, number, started_at, finished_at, outcome, events, bytes,
       truncated, data, usage, uploaded_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict(dev_id, attempt) do update set number = excluded.number, started_at = excluded.started_at,
       finished_at = excluded.finished_at, outcome = excluded.outcome, events = excluded.events,
       bytes = excluded.bytes, truncated = excluded.truncated, data = excluded.data, usage = excluded.usage,
       uploaded_at = excluded.uploaded_at`,
  );
  const listSessions = db.prepare(
    'select attempt, number, started_at, finished_at, outcome, events, truncated, usage from worker_sessions where dev_id = ? order by finished_at desc limit 50',
  );
  const getSession = db.prepare('select * from worker_sessions where dev_id = ? and attempt = ?');

  const sessions = {
    put(b, who, now = Date.now()) {
      const devId = Number(b.devId);
      const number = Number(b.number);
      if (!devId || !number) throw new HttpError(400, 'Нужны devId и number');
      if (typeof b.queueId !== 'string' || !/^[\w-]{1,64}$/.test(b.queueId))
        throw new HttpError(400, 'queueId — запись очереди');
      if (!OUTCOMES.has(b.outcome)) throw new HttpError(400, `outcome — одно из: ${[...OUTCOMES].join(', ')}`);
      const finishedAt = Number.isFinite(b.finishedAt) ? Math.round(b.finishedAt) : now;
      const events = (Array.isArray(b.events) ? b.events : []).map(cleanEvent).filter(Boolean);
      const cut = tail(
        events.map((e) => JSON.stringify(e)),
        1024 * 1024,
      );
      const usage = cleanUsage(b.usage);
      putSessionRow.run(
        devId,
        `${b.queueId}#${number}`,
        number,
        Number.isFinite(b.startedAt) ? Math.round(b.startedAt) : finishedAt,
        finishedAt,
        b.outcome,
        cut.lines.length,
        cut.bytes,
        cut.truncated + (Number.isInteger(b.dropped) ? b.dropped : 0),
        cut.lines.join('\n'),
        usage,
        now,
      );
      return { ok: true, truncated: cut.truncated > 0 };
    },
    list(devId) {
      return listSessions.all(devId).map((r) => ({
        attempt: r.attempt,
        number: r.number,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
        outcome: r.outcome,
        events: r.events,
        truncated: r.truncated,
        usage: parseUsage(r.usage),
      }));
    },
    get(devId, attempt) {
      const r = getSession.get(devId, attempt);
      if (!r) return null;
      return {
        attempt: r.attempt,
        number: r.number,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
        outcome: r.outcome,
        events: r.events,
        truncated: r.truncated,
        usage: parseUsage(r.usage),
        eventsRaw: r.data.split('\n').map((l) => JSON.parse(l)),
      };
    },
  };

  return {
    snapshot,
    sessions,
    /** Статистика для /ready и логов */
    stats() {
      const snap = db.prepare('select count(*) c from worker_snapshot').get().c;
      const sess = db.prepare('select count(*) c from worker_sessions').get().c;
      return { snapshots: snap, sessions: sess };
    },
    close() {
      db.close();
    },
  };
}

/** Идемпотентный перенос worker_snapshot + worker_sessions из pack-server dev.db с backup. */
function migrateFromPack(db, packDataDir) {
  const packDbPath = path.join(packDataDir, 'dev.db');
  if (!fs.existsSync(packDbPath)) {
    console.log(`OCW перенос: pack-server dev.db не найден по ${packDbPath} — пропускаем`);
    return;
  }

  // Резервная копия pack-базы перед копированием.
  const backupDir = path.join(packDataDir, 'dev-backup');
  fs.mkdirSync(backupDir, { recursive: true });
  const day = new Date().toISOString().slice(0, 10).replaceAll(/-/g, '');
  const backupFile = path.join(backupDir, `dev-before-ocw-migration-${day}.db`);
  if (!fs.existsSync(backupFile)) {
    try {
      fs.copyFileSync(packDbPath, backupFile);
      console.log(`OCW перенос: резервная копия pack dev.db — ${backupFile}`);
    } catch (e) {
      console.error(`OCW перенос: не удалось сделать резервную копию pack dev.db: ${e.message}`);
    }
  }

  // Читаем pack-базу readonly (attach через immutable).
  let pack;
  try {
    pack = new DatabaseSync(`file:${packDbPath}?mode=ro&immutable=1`);
  } catch (e) {
    console.error(`OCW перенос: не открыть pack-server dev.db: ${e.message}`);
    return;
  }

  const hasTable = (name) => pack.prepare(`select 1 from sqlite_master where type='table' and name = ?`).get(name);

  const tx = () => {
    db.exec('begin');
    try {
      if (hasTable('worker_snapshot')) {
        const rows = pack
          .prepare('select data, author, updated_at, maintenance from worker_snapshot where id = 1')
          .all();
        for (const r of rows) {
          db.prepare(
            `insert into worker_snapshot (id, data, author, updated_at, maintenance) values (1, ?, ?, ?, ?)
             on conflict(id) do update set data = excluded.data, author = excluded.author, updated_at = excluded.updated_at, maintenance = excluded.maintenance`,
          ).run(r.data, r.author, r.updated_at, r.maintenance ?? null);
        }
      }
      if (hasTable('worker_sessions')) {
        const rows = pack.prepare('select * from worker_sessions').all();
        for (const r of rows) {
          db.prepare(
            `insert into worker_sessions (dev_id, attempt, number, started_at, finished_at, outcome, events, bytes,
               truncated, data, usage, uploaded_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             on conflict(dev_id, attempt) do update set number = excluded.number, started_at = excluded.started_at,
               finished_at = excluded.finished_at, outcome = excluded.outcome, events = excluded.events,
               bytes = excluded.bytes, truncated = excluded.truncated, data = excluded.data, usage = excluded.usage,
               uploaded_at = excluded.uploaded_at`,
          ).run(
            r.dev_id,
            r.attempt,
            r.number,
            r.started_at,
            r.finished_at,
            r.outcome,
            r.events,
            r.bytes,
            r.truncated,
            r.data,
            r.usage ?? '[]',
            r.uploaded_at,
          );
        }
      }
      db.exec('commit');
    } catch (e) {
      db.exec('rollback');
      throw e;
    }
  };

  try {
    tx();
    const nSnap = db.prepare('select count(*) c from worker_snapshot').get().c;
    const nSess = db.prepare('select count(*) c from worker_sessions').get().c;
    console.log(`OCW перенос: worker_snapshot=${nSnap}, worker_sessions=${nSess} из pack-server dev.db`);
  } catch (e) {
    console.error(`OCW перенос: не удалось скопировать состояние из pack-server dev.db: ${e.message}`);
  } finally {
    pack.close();
  }
}

function cleanEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = { k: raw.k, t: Number.isFinite(raw.t) ? Math.round(raw.t) : null };
  const text = (value, limit) => {
    if (typeof value !== 'string') return undefined;
    if (Buffer.byteLength(value) <= limit) return value;
    out.truncated = true;
    return Buffer.from(value)
      .subarray(0, limit)
      .toString('utf8')
      .replace(/\uFFFD$/, '');
  };
  if (raw.v === 2 && typeof raw.id === 'string') {
    out.v = 2;
    out.id = String(raw.id).slice(0, 240);
    out.status = String(raw.status ?? '').slice(0, 24);
    if (raw.truncated) out.truncated = true;
  }
  if (raw.v === 2)
    for (const [field, limit] of [
      ['sessionID', 128],
      ['parentID', 128],
      ['agent', 120],
      ['model', 240],
      ['tierNotice', 1200],
    ]) {
      const value = text(raw[field], limit);
      if (value !== undefined) out[field] = value;
    }
  if (['text', 'reasoning', 'error'].includes(raw.k)) {
    out.text = text(raw.text, 64 * 1024);
    if (out.text === undefined) return null;
  } else if (raw.k === 'tool') {
    out.name = String(raw.name ?? '?').slice(0, 60);
    out.title = String(raw.title ?? '').slice(0, 300);
    out.status = String(raw.status ?? '').slice(0, 24);
    for (const [field, limit] of [
      ['input', 32768],
      ['output', 98304],
      ['error', 8192],
    ]) {
      const value = text(raw[field], limit);
      if (value !== undefined) out[field] = value;
    }
  } else return null;
  return out;
}

function tail(lines, maxBytes) {
  let bytes = 0;
  let start = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    const next = Buffer.byteLength(lines[i]) + 1;
    if (bytes + next > maxBytes) break;
    bytes += next;
    start = i;
  }
  return { lines: lines.slice(start), bytes, truncated: start };
}

function cleanUsage(raw) {
  if (!Array.isArray(raw)) return '[]';
  const out = [];
  const NUM_CAT = ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite'];
  for (const row of raw) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const tokens = {};
    let ok = false;
    for (const cat of NUM_CAT) {
      const v = row.tokens?.[cat];
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        tokens[cat] = Math.round(v);
        ok = true;
      }
    }
    const steps = Number.isInteger(row.steps) && row.steps >= 0 ? row.steps : 0;
    if (!ok && steps === 0) continue;
    out.push({
      role: typeof row.role === 'string' ? row.role.slice(0, 40) : '',
      title: typeof row.title === 'string' ? row.title.slice(0, 200) : '',
      model: typeof row.model === 'string' ? row.model.slice(0, 200) : null,
      status: typeof row.status === 'string' ? row.status.slice(0, 24) : null,
      startedAt: Number.isFinite(row.startedAt) ? Math.round(row.startedAt) : null,
      finishedAt: Number.isFinite(row.finishedAt) ? Math.round(row.finishedAt) : null,
      tokens,
      steps,
    });
  }
  return JSON.stringify(out);
}

function parseUsage(value) {
  try {
    const u = JSON.parse(value ?? '[]');
    return Array.isArray(u) && u.length ? u : null;
  } catch {
    return null;
  }
}
