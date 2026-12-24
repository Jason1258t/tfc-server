import { createHash, timingSafeEqual } from 'node:crypto';
import { HttpError } from './util.mjs';
export const PAIRED_HEADER = 'x-tfc-paired-authority';
const fail = (status) => {
  throw new HttpError(status, 'Закрытая роль выбранного профиля недоступна');
};
export function openPairedHttp(profile) {
  if (!profile) return null;
  const c = profile.raw,
    r = profile.request,
    id = String(c.scope.taskId);
  return {
    authorize(req) {
      const entries = req.headersDistinct[PAIRED_HEADER];
      if (!entries || entries.length !== 1) fail(401);
      const secret = /^Bearer (tfcp_[A-Za-z0-9_-]{43})$/.exec(entries[0])?.[1];
      if (!secret) fail(403);
      const digest = createHash('sha256').update(secret).digest();
      const name = ['controller', 'operator'].find((role) =>
        timingSafeEqual(digest, Buffer.from(c.roles[role].tokenSha256, 'hex')),
      );
      if (!name) fail(403);
      const role = c.roles[name],
        who = Object.freeze({
          id: role.id,
          via: 'key',
          role: name === 'operator' ? 'admin' : 'worker',
          name: name === 'operator' ? 'Оператор выбранного профиля' : 'Контроллер выбранного профиля',
        });
      const url = req.url,
        prefix = '/task-paired/v1/';
      let parts,
        params = new URLSearchParams(),
        post = false;
      if (name === 'controller' && url === prefix + 'worker/reconciliation-capability' && req.method === 'GET')
        parts = ['worker', 'reconciliation-capability'];
      else {
        const m = /^\/task-paired\/v1\/tasks\/([1-9]\d*)\/([a-z-]+)(?:\?([a-zA-Z]+)=([a-f0-9-]+))?$/.exec(url);
        if (!m || m[1] !== id) fail(404);
        const action = m[2];
        parts = ['tasks', id, action];
        const reads = {
          'reconciliation-fence': 'claimIdentity',
          'reconciliation-control': 'claimIdentity',
          'reconcile-receipt': 'completionId',
        };
        if (
          name === 'controller' &&
          req.method === 'GET' &&
          reads[action] &&
          m[3] === reads[action] &&
          /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(m[4]) &&
          (m[3] !== 'claimIdentity' || m[4] === r.claimIdentity)
        )
          params = new URLSearchParams({ [m[3]]: m[4] });
        else if (
          req.method === 'POST' &&
          !m[3] &&
          (name === 'operator'
            ? action === 'reconciliation-check'
            : [
                'reconcile-launch',
                'reconciliation-evidence',
                'reconciliation-stop-evidence',
                ...(r.profileId === 'bounded-engineering-v1'
                  ? ['reconciliation-no-start', 'reconciliation-report', 'reconciliation-check-signed', 'reconciliation-accepted-recovery']
                  : []),
                'reconciliation-arm',
                'reconciliation-revoke',
                'reconcile-attempt-ordered',
              ].includes(action))
        )
          post = true;
        else fail(403);
      }
      if (post) {
        if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) fail(415);
      } else if (
        'transfer-encoding' in req.headers ||
        ('content-length' in req.headers && req.headers['content-length'] !== '0')
      )
        fail(400);
      return { parts, params, post, who };
    },
    checkBody(body, who, parts) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400);
      if (who.id === c.roles.operator.id) {
        const start = body.scope?.receipt ?? body.scope?.binding?.start;
        if (
          !start ||
          start.devId !== c.scope.taskId ||
          start.claimIdentity !== r.claimIdentity ||
          start.project !== r.project ||
          body.scope.invocation !== r.invocation
        )
          fail(403);
      } else if (
        parts?.[2] === 'reconciliation-check-signed' &&
        r.profileId === 'bounded-engineering-v1' &&
        body.scope?.receipt &&
        Object.keys(body).sort().join(',') === 'operatorSignature,scope,signature'
      ) {
        const start = body.scope.receipt;
        if (
          start.devId !== c.scope.taskId ||
          start.claimIdentity !== r.claimIdentity ||
          start.project !== r.project ||
          body.scope.invocation !== r.invocation
        )
          fail(403);
      } else if (
        body.claimIdentity !== r.claimIdentity ||
        ('invocation' in body && body.invocation !== r.invocation) ||
        ('generation' in body && body.generation !== r.generation) ||
        ('attempt' in body && body.attempt !== r.attempt) ||
        ('queueId' in body && body.queueId !== r.queueId) ||
        ('baseRev' in body && body.baseRev !== r.expectedRev + 1)
      )
        fail(403);
    },
  };
}
