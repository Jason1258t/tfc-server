/**
 * Ключи доступа OCW сервера: <DATA_DIR>/keys.json — [{ id, name, role, hash, createdAt, createdBy }].
 * Сам ключ нигде не хранится — только sha256 от него.
 * Ключи OCW отдельные от pack-ключей: pack-ключ не открывает OCW API, а OCW-ключ не открывает pack API.
 * Роли: admin (полный доступ), worker (канал воркера и снимок), site (чтение сайта).
 */
import { createHash, randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { HttpError, readJson, writeJsonAtomic } from './util.mjs';

export const ROLES = ['admin', 'worker', 'site'];
const NAME_RE = /^[\p{L}\p{N}_ .-]{2,32}$/u;

const hashKey = (key) => createHash('sha256').update(String(key)).digest('hex');

export function openAuth(dataDir, { roles = ROLES } = {}) {
  const file = path.join(dataDir, 'keys.json');
  let list = [];
  let byHash = new Map();
  let mtime = null;

  async function load() {
    const st = await fsp.stat(file).catch(() => null);
    const m = st ? `${st.mtimeMs}:${st.size}` : '';
    if (m === mtime) return;
    list = await readJson(file, []);
    byHash = new Map(list.map((k) => [k.hash, k]));
    mtime = m;
  }

  async function save(next) {
    await fsp.mkdir(dataDir, { recursive: true });
    await writeJsonAtomic(file, next);
    mtime = null;
    await load();
  }

  const view = ({ hash: _hash, ...k }) => k;

  return {
    /** { id, name, role } по заголовку Authorization: Bearer <ключ>, иначе null */
    async check(header) {
      const m = /^Bearer (\S+)$/.exec(header ?? '');
      if (!m) return null;
      await load();
      const k = byHash.get(hashKey(m[1]));
      return k ? { id: k.id, name: k.name, role: k.role } : null;
    },

    async hasHash(hash) {
      await load();
      return byHash.has(hash);
    },
    async list() {
      await load();
      return list.map(view);
    },

    /** Новый ключ; сам ключ возвращается один раз */
    async add(name, role, createdBy) {
      name = String(name ?? '').trim();
      if (!NAME_RE.test(name)) throw new HttpError(400, 'Имя ключа — 2–32 символа: буквы, цифры, пробел, _ . -');
      if (!roles.includes(role)) throw new HttpError(400, `Роль — ${roles.join(' или ')}`);
      await load();
      const key = `ocw_${randomBytes(32).toString('base64url')}`;
      const rec = {
        id: randomBytes(6).toString('hex'),
        name,
        role,
        hash: hashKey(key),
        createdAt: new Date().toISOString(),
        createdBy,
      };
      await save([...list, rec]);
      return { ...view(rec), key };
    },

    /** Отзыв; последний ключ администратора не отзывается */
    async revoke(id) {
      await load();
      const k = list.find((x) => x.id === id);
      if (!k) throw new HttpError(404, 'Нет такого ключа');
      if (k.role === 'admin' && list.filter((x) => x.role === 'admin').length === 1)
        throw new HttpError(409, 'Это последний ключ администратора — сначала выдайте другой');
      await save(list.filter((x) => x.id !== id));
      return view(k);
    },
  };
}

/** Кто пришёл: { id, name, role } или 401 */
export async function authorize(header, _role) {
  const m = /^Bearer (\S+)$/.exec(header ?? '');
  if (!m) throw new HttpError(401, 'Нужен ключ: Authorization: Bearer <ключ>');
  // auth.check вызывается с передачей header; здесь только роль
  throw new HttpError(500, 'authorize вызван без auth — используйте openAuth().check');
}

/** Требуемая роль: admin | worker | site; site читает, worker — канал и снимок, admin — всё */
export function requireRole(who, role) {
  if (!who) throw new HttpError(401, 'Нужен ключ OCW: Authorization: Bearer <ключ>');
  if (role === 'admin' && who.role !== 'admin') throw new HttpError(403, 'Нужен ключ администратора OCW');
  if (role === 'worker' && who.role !== 'admin' && who.role !== 'worker')
    throw new HttpError(403, 'Нужен ключ администратора или исполнителя OCW (admin/worker)');
  if (role === 'site' && who.role !== 'admin' && who.role !== 'worker' && who.role !== 'site')
    throw new HttpError(403, 'Нужен ключ OCW любой роли или вход сайта');
  return who;
}
