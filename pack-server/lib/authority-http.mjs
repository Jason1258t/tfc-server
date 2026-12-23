import { createHash, timingSafeEqual } from 'node:crypto';
import { readPrivateJson } from './private-json.mjs';
import { HttpError } from './util.mjs';

export const AUTHORITY_HEADER = 'x-tfc-task-authority';
const deny = (status) => {
  throw new HttpError(status, 'Чтение квитанции TaskService недоступно');
};
export function openAuthorityHttp(filename) {
  if (filename === undefined) return null;
  const c = readPrivateJson(filename);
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
    throw Error('Неверная идентичность чтения квитанций TaskService');
  const principal = Object.freeze({ id: c.id, role: 'authority', via: 'key', name: 'Чтение квитанций TaskService' });
  const hash = Buffer.from(c.tokenSha256, 'hex');
  return {
    principal,
    project: c.project,
    tokenSha256: c.tokenSha256,
    authorize(req) {
      const verified = /^\/task-authority\/v1\/tasks\/([1-9]\d*)\/verified-(consume|closure)-receipt$/.exec(req.url);
      const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
      const match = new RegExp(
        '^/task-authority/v1/tasks/([1-9]\\d*)/consume-receipt\\?claimIdentity=(' +
          uuid +
          ')&invocation=(' +
          uuid +
          ')$',
      ).exec(req.url);
      if (!(match || verified) || !Number.isSafeInteger(Number((match ?? verified)[1]))) deny(404);
      if (req.method !== (verified ? 'POST' : 'GET')) deny(405);
      if (
        !verified &&
        (Object.hasOwn(req.headers, 'transfer-encoding') ||
          (Object.hasOwn(req.headers, 'content-length') && req.headers['content-length'] !== '0'))
      )
        deny(400);
      const auth = req.headersDistinct[AUTHORITY_HEADER];
      if (!auth || auth.length !== 1) deny(401);
      const token = /^Bearer (tfcu_[A-Za-z0-9_-]{43})$/.exec(auth[0])?.[1];
      if (!token || !timingSafeEqual(hash, createHash('sha256').update(token).digest())) deny(403);
      if (verified) {
        if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) deny(415);
        return {
          parts: [
            'tasks',
            verified[1],
            verified[2] === 'closure' ? 'authority-verified-closure-receipt' : 'authority-verified-consume-receipt',
          ],
          params: new URLSearchParams(),
          post: true,
        };
      }
      return {
        parts: ['tasks', match[1], 'authority-consume-receipt'],
        params: new URLSearchParams({ claimIdentity: match[2], invocation: match[3] }),
      };
    },
    checkResult(result) {
      if ((result?.verifiedRequest?.project ?? result?.startReceipt?.project) !== c.project) deny(403);
    },
  };
}
