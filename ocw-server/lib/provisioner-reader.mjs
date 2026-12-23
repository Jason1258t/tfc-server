import { HttpError } from './util.mjs';
const deny = () => {
  throw new HttpError(403, 'Only canonical provisioning reads are permitted');
};
/** A separate site identity restricted to exact direct TaskService reads. */
export async function provisionerReaderGuard(auth, id, { launcher, controller } = {}) {
  if (id === undefined) return null;
  if (
    !/^[a-f0-9]{12}$/.test(id) ||
    id === launcher ||
    id === controller ||
    !(await auth.list()).some((k) => k.id === id && k.role === 'site' && !k.exp)
  )
    throw Error('Dedicated provisioning reader required');
  return async (req) => {
    const values = req.headersDistinct.authorization ?? [];
    let selected = false;
    for (const value of values) if ((await auth.check(value))?.id === id) selected = true;
    if (!selected) return;
    if (
      values.length !== 1 ||
      req.method !== 'GET' ||
      Object.keys(req.headers).some((h) =>
        [
          'x-firebase-appcheck',
          'x-ocw-artifact',
          'x-ocw-task-authority',
          'x-tfc-task-authority',
          'x-tfc-task-admission',
          'x-tfc-paired-authority',
          'x-ocw-provisioner',
          'x-tfc-reconciliation-authorization',
          'x-tfc-daily-report-authorization',
          'x-tfc-panel-queue',
          'transfer-encoding',
        ].includes(h),
      ) ||
      (Object.hasOwn(req.headers, 'content-length') && req.headers['content-length'] !== '0')
    )
      deny();
    const url = req.url ?? '';
    const open = /^\/tasks\?state=open&sort=created_at&limit=200&offset=(0|[1-9]\d{0,6})$/.test(url);
    const queued = url === '/tasks?state=queued&sort=queued_at&limit=1000&offset=0';
    const task = /^\/tasks\/tfc%3Apack%2Fpack%3A[1-9]\d{0,15}$/.test(url);
    if (!(open || queued || task)) deny();
  };
}
