import { verifyAppCheck, verifyIdTokenClaims } from './firebase-auth.mjs';
import { HttpError } from './util.mjs';
import { requireRole } from './auth.mjs';

export async function panelIdentity(req, config, auth, verify = { verifyAppCheck, verifyIdTokenClaims }) {
  const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
  if (token?.split('.').length !== 3) return requireRole(await auth.check(req.headers.authorization), 'site');
  const appCheck = req.headers['x-firebase-appcheck'];
  if (!config.firebaseProject || !config.appCheckProject || !appCheck)
    throw new HttpError(401, 'Требуются Firebase и App Check');
  let claims;
  try {
    const app = await verify.verifyAppCheck(appCheck, config.appCheckProject);
    claims = await verify.verifyIdTokenClaims(token, config.firebaseProject);
    if (app?.exp) claims = { ...claims, exp: Math.min(app.exp, claims.exp) };
  } catch {
    throw new HttpError(401, 'Недействительный токен Firebase или App Check');
  }
  if (claims.player !== true) throw new HttpError(403, 'Требуется доступ игрока');
  return { id: claims.sub, name: claims.sub, role: claims.role === 'admin' ? 'admin' : 'site', exp: claims.exp };
}

export function materialize(env, store, streams, workerId) {
  if (!Number.isSafeInteger(env.workerEpoch) || env.workerEpoch < 1) throw new Error('Неверная эпоха воркера');
  if (env.workerId !== workerId) throw new Error('Другой воркер');
  return store.events.apply(env, () => writeEvent(env, store, streams, workerId));
}
function writeEvent(env, store, streams, workerId) {
  const who = { name: workerId };
  if (env.type === 'snapshot') {
    const prev = store.snapshot.get();
    if (
      !Number.isSafeInteger(env.stateVersion) ||
      env.stateVersion < 1 ||
      !env.payload ||
      Array.isArray(env.payload) ||
      typeof env.payload !== 'object'
    )
      throw new Error('Неверный снимок');
    if (
      prev?.workerEpoch > env.workerEpoch ||
      (prev?.workerEpoch === env.workerEpoch &&
        (prev.stateVersion > env.stateVersion || prev.occurredAt > env.occurredAt || prev.eventId === env.eventId))
    )
      return;
    const worker = store.snapshot.put(
      {
        workerEpoch: env.workerEpoch,
        stateVersion: env.stateVersion,
        eventId: env.eventId,
        occurredAt: env.occurredAt,
        ...Object.fromEntries(
          Object.entries(env.payload).filter(
            ([k]) => !['workerEpoch', 'stateVersion', 'eventId', 'occurredAt'].includes(k),
          ),
        ),
      },
      who,
      Math.min(env.occurredAt, Date.now()),
      8 * 1024 * 1024,
    );
    return () => streams.publish(worker);
  } else if (env.type === 'event') return streams.workerPost(env.payload, who);
  throw new Error('Неизвестный вид события');
}

export async function panelCommand(integration, workerId, body, actor, executorId, action, expiry) {
  const { commandId, expectedStateVersion, expectedWorkerEpoch } = body ?? {};
  if (
    typeof commandId !== 'string' ||
    !/^[\w-]{1,128}$/.test(commandId) ||
    !Number.isSafeInteger(expectedWorkerEpoch) ||
    expectedWorkerEpoch < 1 ||
    !Number.isSafeInteger(expectedStateVersion) ||
    expectedStateVersion < 1
  )
    throw new HttpError(400, 'Нужны commandId, expectedWorkerEpoch и expectedStateVersion');
  return integration.handleCommand({
    workerId,
    commandId,
    expectedStateVersion,
    actor,
    method: action === 'pause' ? 'PauseExecutor' : 'ResumeExecutor',
    payload: { executorId, expectedWorkerEpoch },
    expiresAt: Math.min(expiry ?? Infinity, Date.now() + 30000),
  });
}

export function commandView(row) {
  if (!row) throw new HttpError(404, 'Команда не найдена');
  if (row.state === 'applied' && (!row.expectedWorkerEpoch || row.result?.workerEpoch !== row.expectedWorkerEpoch))
    throw new HttpError(409, 'stale_epoch');
  return {
    commandId: row.commandId,
    expectedWorkerEpoch: row.expectedWorkerEpoch,
    state: row.state,
    stateVersion: row.stateVersion,
    result: row.result ? { ...row.result, executorId: row.target ?? '' } : null,
    error: row.result?.error,
  };
}
