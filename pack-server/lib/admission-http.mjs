import fs from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { HttpError } from './util.mjs';

export const ADMISSION_HEADER = 'x-tfc-task-admission';
const fields = new Set([
  'queueId',
  'generation',
  'attempt',
  'claimIdentity',
  'project',
  'expectedRev',
  'executorId',
  'profileId',
  'branch',
  'note',
  'stateVersion',
  'expiresAt',
]);
const deny = (status) => {
  throw new HttpError(status, 'Служебный допуск TaskService недоступен');
};

export function openAdmissionHttp(filename, principalId, { invocation = false } = {}) {
  if (filename === undefined) return null;
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let c;
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid() ||
      (stat.mode & 0o7777) !== 0o600 ||
      stat.nlink !== 1 ||
      stat.size > 4096
    )
      throw Error('Небезопасный файл допуска TaskService');
    const buf = Buffer.alloc(4097);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytes > 4096) throw Error('Размер файла допуска TaskService');
    try {
      c = JSON.parse(buf.toString('utf8', 0, bytes));
    } catch {
      throw Error('Неверный файл допуска TaskService');
    }
  } finally {
    fs.closeSync(fd);
  }
  if (
    !c ||
    Object.keys(c).sort().join(',') !== 'id,project,role,tokenSha256' ||
    c.role !== 'worker' ||
    typeof c.id !== 'string' ||
    c.id !== principalId ||
    !/^admission:[a-z0-9-]{1,48}$/.test(c.id) ||
    typeof c.project !== 'string' ||
    !/^[-a-z0-9._]{1,40}$/.test(c.project) ||
    typeof c.tokenSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(c.tokenSha256)
  )
    throw Error('Неверная идентичность допуска TaskService');
  const principal = Object.freeze({ id: c.id, role: c.role, name: 'TaskService', via: 'key' });
  const hash = Buffer.from(c.tokenSha256, 'hex');
  return {
    principal,
    tokenSha256: c.tokenSha256,
    authorize(req) {
      const match = /^\/task-admission\/v1\/tasks\/([1-9]\d*)\/(start-admitted|admitted-receipt)$/.exec(req.url);
      if (!match || !Number.isSafeInteger(Number(match[1]))) deny(404);
      if (req.method !== 'POST') deny(405);
      const auth = req.headersDistinct[ADMISSION_HEADER];
      if (!auth || auth.length !== 1) deny(401);
      const secret = /^Bearer (tfca_[A-Za-z0-9_-]{43})$/.exec(auth[0])?.[1];
      if (!secret || !timingSafeEqual(hash, createHash('sha256').update(secret).digest())) deny(403);
      if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) deny(415);
      return ['tasks', match[1], match[2]];
    },
    checkBody(body) {
      if (
        !body ||
        typeof body !== 'object' ||
        Array.isArray(body) ||
        Object.keys(body).some((k) => !fields.has(k) && !(invocation === true && k === 'invocation'))
      )
        deny(400);
      if (body.project !== c.project) deny(403);
    },
  };
}
