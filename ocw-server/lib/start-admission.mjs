import { HttpError } from './util.mjs';

// Для допуска принимается только текущее состояние, подтверждённое приватным каналом WSS.
export async function startAdmission({
  principal,
  workerId,
  who,
  taskStore,
  ref,
  request,
  snapshot,
  now = Date.now(),
  lookupOnly = false,
}) {
  if (!principal || who.role !== 'worker' || who.id !== principal)
    throw new HttpError(403, 'Нужен ключ запуска TaskService');
  if (!taskStore.admit) throw new HttpError(422, 'Источник задач не поддерживает адресный допуск');
  const { queueId, generation, attempt, claimIdentity, project, expectedRev, executorId, profileId, branch, note } =
    request ?? {};
  const row = validateAdmission(snapshot, workerId, request, now);
  const binding = {
    queueId,
    generation,
    attempt,
    claimIdentity,
    project,
    expectedRev,
    executorId,
    profileId,
    branch,
    note,
  };
  const result = lookupOnly
    ? await taskStore.lookupAdmission(ref, binding)
    : await taskStore.admit(ref, row.devId, {
        ...binding,
        stateVersion: snapshot.stateVersion,
        expiresAt: snapshot.publishedAt + 15000,
      });
  return { ...result, apiVersion: 'task-service/v1' };
}

export function validateAdmission(snapshot, workerId, request, now = Date.now()) {
  const { queueId, generation, attempt, project, expectedRev, executorId, profileId } = request ?? {};
  const row = snapshot?.currentByExecutor?.[executorId];
  const instances = snapshot?.instances;
  if (
    !row ||
    !Array.isArray(instances) ||
    !instances.some((i) => i.id === executorId && i.paused === false) ||
    snapshot.paused !== false ||
    snapshot.publishedBy !== workerId ||
    !Number.isSafeInteger(snapshot.publishedAt) ||
    snapshot.publishedAt > now ||
    now - snapshot.publishedAt >= 15000 ||
    !Number.isSafeInteger(row.devId) ||
    row.devId < 1 ||
    row.queueId !== queueId ||
    row.project !== project ||
    row.executorId !== executorId ||
    row.executionProfileId !== profileId ||
    row.trackerRev !== expectedRev ||
    row.queueGeneration !== generation ||
    row.attempts !== attempt ||
    Object.entries(snapshot.currentByExecutor).some(
      ([id, item]) => id !== executorId && item && (item.devId === row.devId || item.queueId === queueId),
    )
  )
    throw new HttpError(409, 'Нет свежего подтверждения запуска');
  return row;
}
