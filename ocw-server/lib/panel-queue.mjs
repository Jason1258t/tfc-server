import { HttpError } from './util.mjs';
import { panelIdentity } from './panel.mjs';

export async function panelQueue(req, config, store, requireWrite, read, verify) {
  if (!store.queueCommand || req.url !== '/tasks/queue/commands')
    throw new HttpError(404, 'Команды очереди недоступны');
  if (req.method !== 'POST') throw new HttpError(405, 'Нужен POST');
  if (
    req.headersDistinct.authorization?.length !== 1 ||
    req.headersDistinct['x-firebase-appcheck']?.length !== 1 ||
    !/^Bearer [^.\s]+\.[^.\s]+\.[^.\s]+$/.test(req.headers.authorization ?? '') ||
    'x-tfc-panel-queue' in req.headers
  )
    throw new HttpError(403, 'Нужны Firebase и App Check');
  const actor = await panelIdentity(req, config, null, verify);
  if (actor.role !== 'admin' || !actor.id) throw new HttpError(403, 'Нужен администратор панели');
  requireWrite();
  const body = await read(req, 65536);
  if (!Number.isSafeInteger(actor.exp) || actor.exp <= Date.now() / 1000) throw new HttpError(401, 'Вход истёк');
  if (
    !body ||
    Object.keys(body).sort().join(',') !== 'action,commandId,project,tasks' ||
    !Array.isArray(body.tasks) ||
    body.tasks.length > 200
  )
    throw new HttpError(400, 'Неверная команда очереди');
  return store.queueCommand({ ...body, actor: actor.id });
}
