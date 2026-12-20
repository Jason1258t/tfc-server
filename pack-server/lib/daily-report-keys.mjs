/** Scoped service credentials: kept OUT of keys.json so older Pack versions cannot authorize them. */
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, unlink } from 'node:fs/promises';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { hashKey, newKeySecret } from './keys.mjs';
import { HttpError, SHA256_RE } from './util.mjs';

export const DAILY_REPORT_WRITER = 'daily-report-delivery';
export const DAILY_REPORT_AUTH_HEADER = 'x-tfc-daily-report-authorization';
const FILE_NAME = 'daily-report-delivery-keys';
const NAME = /^[\p{L}\p{N}_ .-]{2,32}$/u;
const ID = /^[a-f0-9]{12}$/;
const TOKEN_PREFIX = /^Bearer[ \t]+tfc_daily_/i;
const TOKEN = /^Bearer (tfc_daily_([a-f0-9]{12})_[A-Za-z0-9_-]{43})$/;
const DAY_MS = 86_400_000;
const MAX_TTL_DAYS = 90;
const RECORD_FIELDS = ['id', 'role', 'name', 'hash', 'createdAt', 'expiresAt'];

export const isDailyReportCredential = (header) => typeof header === 'string' && TOKEN_PREFIX.test(header);
export const isDailyReportWrite = (request) => request.method === 'POST' && request.url === '/dev/daily-reports';

function privateMode(stat) {
  return typeof process.getuid === 'function' && stat.uid === process.getuid() && (stat.mode & 0o077) === 0;
}

async function privateDir(dir) {
  const stat = await lstat(dir);
  if (!stat.isDirectory() || !privateMode(stat))
    throw new Error('Владелец и права каталога ключей должны быть приватными');
}

async function readRecord(file, id) {
  let fd;
  try {
    fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await fd.stat();
    if (!stat.isFile() || !privateMode(stat) || stat.size > 4096) return null;
    const row = JSON.parse(await fd.readFile('utf8'));
    if (
      !row ||
      Array.isArray(row) ||
      Object.keys(row).length !== RECORD_FIELDS.length ||
      RECORD_FIELDS.some((key) => !Object.hasOwn(row, key)) ||
      row.id !== id ||
      row.role !== DAILY_REPORT_WRITER ||
      typeof row.name !== 'string' ||
      !NAME.test(row.name) ||
      typeof row.hash !== 'string' ||
      !SHA256_RE.test(row.hash)
    )
      return null;
    const created = Date.parse(row.createdAt);
    const expires = Date.parse(row.expiresAt);
    if (
      !Number.isFinite(created) ||
      !Number.isFinite(expires) ||
      new Date(created).toISOString() !== row.createdAt ||
      new Date(expires).toISOString() !== row.expiresAt ||
      expires <= created ||
      expires - created > MAX_TTL_DAYS * DAY_MS
    )
      return null;
    return row;
  } catch {
    return null;
  } finally {
    await fd?.close();
  }
}

export function openDailyReportKeys(dataDir) {
  const data = path.resolve(dataDir);
  const store = path.join(data, FILE_NAME);
  const recordPath = (id) => path.join(store, `${id}.json`);
  const summary = ({ id, name, createdAt, expiresAt }) => ({
    id,
    name,
    createdAt,
    expiresAt,
    role: DAILY_REPORT_WRITER,
  });

  return {
    /** No cache: revocation of a key is observed on the next authentication. */
    async check(header) {
      const match = TOKEN.exec(header ?? '');
      if (!match) return null;
      try {
        await privateDir(store);
      } catch {
        return null;
      }
      const [, key, id] = match;
      const row = await readRecord(recordPath(id), id);
      const now = Date.now();
      if (
        !row ||
        Date.parse(row.createdAt) > now ||
        Date.parse(row.expiresAt) <= now ||
        !timingSafeEqual(Buffer.from(row.hash, 'hex'), Buffer.from(hashKey(key), 'hex'))
      )
        return null;
      return { id, name: row.name, role: DAILY_REPORT_WRITER };
    },
    /** Local operator only: one-time delivery to a new private file, never stdout or the normal key registry. */
    async issue(name, output, ttlDays = 30) {
      if (typeof name !== 'string' || !NAME.test(name.trim()))
        throw new HttpError(400, 'Имя ключа сводок — 2–32 символа: буквы, цифры, пробел, _ . -');
      if (typeof output !== 'string' || !path.isAbsolute(output))
        throw new HttpError(400, 'Нужен абсолютный путь нового приватного файла для ключа');
      if (!Number.isSafeInteger(ttlDays) || ttlDays < 1 || ttlDays > MAX_TTL_DAYS)
        throw new HttpError(400, 'Срок ключа сводок — от 1 до 90 дней');
      const outputDir = path.dirname(output);
      await privateDir(outputDir);
      // A transport file cannot overwrite Pack configuration or land in its backups.
      const relative = path.relative(await realpath(data), path.join(await realpath(outputDir), path.basename(output)));
      if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)))
        throw new HttpError(400, 'Файл выдачи должен быть вне каталога данных Pack');

      await mkdir(store, { mode: 0o700, recursive: true });
      await privateDir(store);
      const id = randomBytes(6).toString('hex');
      const key = `tfc_daily_${id}_${newKeySecret()}`;
      const now = Date.now();
      const row = {
        id,
        role: DAILY_REPORT_WRITER,
        name: name.trim(),
        hash: hashKey(key),
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + ttlDays * DAY_MS).toISOString(),
      };
      let issued;
      let saved;
      try {
        issued = await open(output, 'wx', 0o600);
        await issued.writeFile(`${key}\n`, 'utf8');
        await issued.sync();
        saved = await open(recordPath(id), 'wx', 0o600);
        await saved.writeFile(JSON.stringify(row), 'utf8');
        await saved.sync();
      } catch (error) {
        if (saved) await unlink(recordPath(id)).catch(() => {});
        if (issued) await unlink(output).catch(() => {});
        throw error;
      } finally {
        await saved?.close();
        await issued?.close();
      }
      return summary(row);
    },
    async list() {
      try {
        await privateDir(store);
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
      const records = [];
      for (const file of await readdir(store)) {
        const id = path.basename(file, '.json');
        if (file !== `${id}.json` || !ID.test(id)) continue;
        const row = await readRecord(recordPath(id), id);
        if (row) records.push(summary(row));
      }
      return records;
    },
    async revoke(id) {
      if (typeof id !== 'string' || !ID.test(id)) throw new HttpError(400, 'Некорректный ID ключа сводок');
      try {
        await privateDir(store);
        await unlink(recordPath(id));
      } catch (error) {
        if (error.code === 'ENOENT') throw new HttpError(404, 'Нет такого ключа сводок');
        throw error;
      }
    },
  };
}
