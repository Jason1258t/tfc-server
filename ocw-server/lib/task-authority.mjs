import { createHash, timingSafeEqual } from 'node:crypto';
import { readServiceFile } from './admission-http.mjs';
import { HttpError } from './util.mjs';
export const TASK_AUTHORITY_HEADER = 'x-ocw-task-authority';
const fail = (status) => {
  throw new HttpError(status, 'Проверка квитанции TaskService недоступна');
};
export function authorityReadCapability(store) {
  return typeof store.readAuthority === 'function'
    ? { protocol: 'task-authority/v1', kinds: store.authorityReadKinds ?? ['consumed'] }
    : 'unsupported';
}
export function openTaskAuthority(filename) {
  if (filename === undefined) return null;
  let c;
  try {
    c = JSON.parse(readServiceFile(filename, 4096));
  } catch {
    throw Error('Неверный файл ключа чтения TaskService');
  }
  if (
    !c ||
    Object.keys(c).sort().join(',') !== 'id,project,role,tokenSha256' ||
    c.role !== 'authority' ||
    typeof c.id !== 'string' ||
    !/^authority:[a-z0-9-]{1,48}$/.test(c.id) ||
    typeof c.project !== 'string' ||
    !/^[-a-z0-9._]{1,40}$/.test(c.project) ||
    typeof c.tokenSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(c.tokenSha256)
  )
    throw Error('Неверный ключ чтения TaskService');
  return {
    id: c.id,
    project: c.project,
    tokenSha256: c.tokenSha256,
    authorize(req) {
      const m = /^\/task-authority\/v1\/tasks\/([^/?]+)\/verified-(consume|closure)-receipt$/.exec(req.url);
      if (!m) fail(404);
      if (req.method !== 'POST') fail(405);
      const entries = req.headersDistinct[TASK_AUTHORITY_HEADER];
      if (!entries || entries.length !== 1) fail(401);
      const token = /^Bearer (ocwu_[A-Za-z0-9_-]{43})$/.exec(entries[0])?.[1];
      if (!token || !timingSafeEqual(Buffer.from(c.tokenSha256, 'hex'), createHash('sha256').update(token).digest()))
        fail(403);
      if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) fail(415);
      let ref;
      try {
        ref = decodeURIComponent(m[1]);
      } catch {
        fail(400);
      }
      if (!ref || encodeURIComponent(ref) !== m[1] || ref.length > 512) fail(400);
      return { ref, closure: m[2] === 'closure' };
    },
    checkRequest(body) {
      if (body?.request?.project !== c.project) fail(403);
    },
  };
}
