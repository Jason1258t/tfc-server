/**
 * Живой снимок воркера (dev #491): воркер сам публикует своё состояние (PUT /dev/worker) — сайт ходит
 * на сервер сборки, к воркеру напрямую доступа нет. Хранение — одна строка в dev.db: историю попыток
 * и размер ждущих записей режет сам воркер, сервер всё равно не доверяет размерам и форме. Публикация —
 * только ключом роли admin/worker (isWorkerKey); читают как обычные /dev-данные.
 */
import { HttpError } from './util.mjs';

const SCHEMA = `create table if not exists worker_snapshot (
  id integer primary key check (id = 1),
  data text not null,
  author text not null,
  updated_at integer not null
);`;

const bad = (msg) => new HttpError(400, msg);
/** Воркер приходит на сервер сборки ключом: снимок и канал — роли admin и worker (вход сайта и игрок — нет) */
export const isWorkerKey = (who) => who.via === 'key' && (who.role === 'admin' || who.role === 'worker');
const MAX_STRING = 2000;
const MAX_ARRAY = 100;
const MAX_TOTAL = 256 * 1024;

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

export function openWorkerSnapshot(db) {
  db.exec(SCHEMA);
  const putRow = db.prepare(
    `insert into worker_snapshot (id, data, author, updated_at) values (1, ?, ?, ?)
     on conflict(id) do update set data = excluded.data, author = excluded.author, updated_at = excluded.updated_at`,
  );
  const getRow = db.prepare('select data, author, updated_at from worker_snapshot where id = 1');

  /** GET /dev/worker — снимок с моментом публикации; нет ни одного — null */
  const get = () => {
    const row = getRow.get();
    if (!row) return null;
    try {
      return { ...JSON.parse(row.data), publishedAt: row.updated_at, publishedBy: row.author };
    } catch {
      return null;
    }
  };

  return {
    /** PUT /dev/worker — тело воркера; who — ключ, которым пришёл воркер */
    put(body, who, now = Date.now()) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Снимок — объект');
      const waiting = Array.isArray(body.waiting) ? body.waiting : [];
      const history = Array.isArray(body.history) ? body.history : [];
      // Записи без номера dev-задачи сайт разложить не сможет — их не храним
      const withDev = (list) =>
        list.filter((x) => x && typeof x === 'object' && Number.isInteger(x.devId) && x.devId > 0);
      const snapshot = limited({ ...body, waiting: withDev(waiting), history: withDev(history) });
      const json = JSON.stringify(snapshot);
      if (json.length > MAX_TOTAL) throw bad('Снимок слишком большой');
      putRow.run(json, who.name, now);
      return get();
    },
    get,
  };
}
