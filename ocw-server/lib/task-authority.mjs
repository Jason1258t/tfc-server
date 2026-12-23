import fs from 'node:fs';
import path from 'node:path';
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

// Root-installed project-scoped read authority roster for the dynamic Pack
// registry. The common token is still isolated; request project selects only
// an exact approved reader. Never infer projects from user supplied TaskRef.
export function openTaskAuthorityPool(filename) {
  if (filename === undefined) return null;
  if (!path.isAbsolute(filename) || fs.realpathSync(filename) !== filename) fail(403);
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let c;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.uid !== 0 || (st.mode & 0o7777) !== 0o444 || st.nlink !== 1 || st.size > 65536) fail(403);
    for (let d = path.dirname(filename); ; d = path.dirname(d)) {
      const s = fs.lstatSync(d);
      if (!s.isDirectory() || s.uid !== 0 || s.mode & 0o022) fail(403);
      if (d === '/') break;
    }
    c = JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally {
    fs.closeSync(fd);
  }
  if (
    !c ||
    Object.keys(c).sort().join(',') !== 'files,schema' ||
    c.schema !== 1 ||
    !c.files ||
    Array.isArray(c.files) ||
    typeof c.files !== 'object'
  )
    fail(403);
  const rows = Object.entries(c.files);
  if (!rows.length || rows.length > 128) fail(403);
  const readers = new Map();
  for (const [project, file] of rows) {
    if (
      !/^[-a-z0-9._]{1,40}$/.test(project) ||
      typeof file !== 'string' ||
      !path.isAbsolute(file) ||
      fs.realpathSync(file) !== file
    )
      fail(403);
    const r = openTaskAuthority(file);
    if (r.project !== project) fail(403);
    readers.set(project, r);
  }
  const first = readers.values().next().value;
  if ([...readers.values()].some((r) => r.id !== first.id || r.tokenSha256 !== first.tokenSha256)) fail(403);
  return Object.freeze({
    first,
    reader(project) {
      const r = readers.get(project);
      if (!r) fail(403);
      return r;
    },
  });
}
