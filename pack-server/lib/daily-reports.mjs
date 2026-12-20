/**
 * Операторские ежедневные сводки DailyWorkerReport v1 — закрытая идемпотентная доставка
 * в существующую инфраструктуру Dev-отчётов (<DATA_DIR>/dev.db, таблица daily_reports).
 *
 * Не публичный file store, не Firestore, не outra pipeline. Хранение рядом с текущим
 * backend (dev.db), отдельно от публичных player/stand/ZIP отчётов (reports.db) и их
 * deep links. Схема не меняется без отдельной dev-задачи.
 *
 * Поля входа строго по allowlist: schemaVersion, key, payload (bounded JSON),
 * metadata (bounded), links (только канонические Dev-ссылки, без URL/бинов/личных файлов).
 * Запись — только ключ администратора (штатная служебная идентичность). Чтение — в
 * операторском контуре Dev-auth (админ-ключ или admin+player сайта), сортировка/лимит по дате,
 * явное 404. Стабильный reportKey + hash payload: тот же ключ/тот же payload → прежний id;
 * иной payload под тем же ключом → 409 без перезаписи; параллельные запросы — без дублей.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { HttpError } from './util.mjs';
import { shape, validateDailyReport } from './daily-report-contract.mjs';

const SCHEMA_VERSION = 1;
const SCHEMA = `
pragma journal_mode = wal;
pragma foreign_keys = on;
create table if not exists daily_reports (
  id text primary key,
  report_key text not null unique,
  payload_sha256 text not null,
  schema_version integer not null,
  payload text not null,
  metadata text not null default '{}',
  links_json text not null default '[]',
  author text not null,
  created_at integer not null,
  updated_at integer not null
);
create index if not exists daily_reports_key on daily_reports(report_key);
create index if not exists daily_reports_created on daily_reports(created_at desc, id);
`;

const MAX_PAYLOAD_BYTES = 64 * 1024;
const MAX_METADATA_BYTES = 8 * 1024;
const MAX_LINKS = 10;
const MAX_KEY_LENGTH = 128;
// Ключ отчёта, например daily-worker-report:v1|Europe/Moscow|2026-12-19
const KEY_RE = /^daily-worker-report:v1\|[A-Za-z0-9_+./-]+\|\d{4}-\d{2}-\d{2}$/;

// Каноническая Dev-ссылка: #175, #175.3, doc:12, doc:12#Раздел, note:881
const DEV_REF_RE = /^(?:#\d+(?:\.\d+)?|doc:\d+(?:#[\p{L}\p{N} _.-]{1,100})?|note:\d+)$/u;

const bad = (msg) => new HttpError(400, msg);

export { inputFields };

/** Строгий allowlist полей входа. */
function inputFields(b) {
  shape(b, ['schemaVersion', 'key', 'payload'], ['metadata', 'links'], 'daily report envelope');
  const schemaVersion = b.schemaVersion;
  if (!Number.isInteger(schemaVersion) || schemaVersion !== SCHEMA_VERSION)
    throw bad(`schemaVersion — целое, сейчас поддерживается только ${SCHEMA_VERSION}`);
  const key = b.key;
  if (typeof key !== 'string' || key.length > MAX_KEY_LENGTH || !KEY_RE.test(key))
    throw bad('Некорректный ключ ежедневной сводки');
  const payload = b.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw bad('payload — объект');
  const payloadBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (payloadBytes > MAX_PAYLOAD_BYTES) throw bad(`payload — не больше ${MAX_PAYLOAD_BYTES} байт`);
  validateDailyReport(payload, key);
  const metadata = b.metadata === undefined ? {} : b.metadata;
  shape(metadata, [], ['source', 'runId'], 'metadata');
  if (Object.values(metadata).some((value) => typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(value)))
    throw bad('Некорректные метаданные');
  const metadataBytes = Buffer.byteLength(JSON.stringify(metadata), 'utf8');
  if (metadataBytes > MAX_METADATA_BYTES) throw bad(`metadata — не больше ${MAX_METADATA_BYTES} байт`);
  const links = b.links === undefined ? [] : b.links;
  if (!Array.isArray(links)) throw bad('links — массив');
  if (links.length > MAX_LINKS) throw bad(`links — не больше ${MAX_LINKS}`);
  for (const link of links) {
    if (typeof link !== 'string' || !DEV_REF_RE.test(link))
      throw bad(`link — каноническая Dev-ссылка (#N, doc:N[#раздел], note:N)`);
  }
  return { schemaVersion, key, payload, metadata, links };
}

const ID_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** id в стиле Firestore — 20 букв и цифр, стабильный для ссылки. */
function stableId() {
  let id = '';
  const buf = randomBytes(20);
  for (let i = 0; i < 20; i++) id += ID_CHARS[buf[i] % 62];
  return id;
}

function shaOf(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

const out = (r) => {
  let metadata = {};
  try {
    const parsed = JSON.parse(r.metadata ?? '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed;
  } catch {}
  let links = [];
  try {
    const parsed = JSON.parse(r.links_json ?? '[]');
    if (Array.isArray(parsed)) links = parsed;
  } catch {}
  return {
    id: r.id,
    reportKey: r.report_key,
    schemaVersion: r.schema_version,
    payload: JSON.parse(r.payload),
    metadata,
    links,
    author: r.author,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
};

export function openDailyReports(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'dev.db'));
  db.exec(SCHEMA);

  const q = {
    byKey: db.prepare('select * from daily_reports where report_key = ?'),
    byId: db.prepare('select * from daily_reports where id = ?'),
    list: db.prepare(
      `select * from daily_reports order by json_extract(payload, '$.date') desc, created_at desc, id limit ?`,
    ),
    add: db.prepare(
      `insert into daily_reports (id, report_key, payload_sha256, schema_version, payload, metadata, links_json, author, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
  };

  /**
   * Идемпотентная запись. Тот же ключ + тот же payload → прежний id.
   * Тот же ключ + иной payload → 409 без перезаписи. Атомарно key+payload hash.
   */
  function put(fields, author) {
    const now = Date.now();
    const id = stableId();
    const payloadHash = shaOf(fields.payload);
    db.exec('begin immediate');
    try {
      const existing = q.byKey.get(fields.key);
      if (existing) {
        if (existing.payload_sha256 !== payloadHash) {
          db.exec('rollback');
          throw new HttpError(409, `Отчёт с ключом ${fields.key} уже существует с другим содержимым`);
        }
        db.exec('commit');
        return { report: out(existing), existed: true };
      }
      q.add.run(
        id,
        fields.key,
        payloadHash,
        fields.schemaVersion,
        JSON.stringify(fields.payload),
        JSON.stringify(fields.metadata),
        JSON.stringify(fields.links),
        author,
        now,
        now,
      );
      db.exec('commit');
      return { report: out(q.byId.get(id)), existed: false };
    } catch (e) {
      try {
        db.exec('rollback');
      } catch {}
      if (e instanceof HttpError) throw e;
      throw new HttpError(500, 'Не удалось записать сводку');
    }
  }

  function getByKey(key) {
    const r = q.byKey.get(key);
    if (!r) throw new HttpError(404, `Сводки с ключом ${key} не найдено`);
    return out(r);
  }

  function getById(id) {
    const r = q.byId.get(id);
    if (!r) throw new HttpError(404, `Нет сводки ${id}`);
    return out(r);
  }

  function list({ limit = 50 } = {}) {
    const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50;
    return q.list.all(n).map(out);
  }

  return { put, getByKey, getById, list, close: () => db.close() };
}
