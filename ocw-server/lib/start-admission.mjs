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
  consume = false,
}) {
  if (!principal || who.role !== 'worker' || who.id !== principal)
    throw new HttpError(403, 'Нужен ключ запуска TaskService');
  if (!taskStore.admit) throw new HttpError(422, 'Источник задач не поддерживает адресный допуск');
  const { queueId, generation, attempt, claimIdentity, project, expectedRev, executorId, profileId, branch, note } =
    request ?? {};
  if (profileId === 'bounded-docs-review-v1' && (!taskStore.pairedController || !request.invocation))
    throw new HttpError(409, 'Нужен парный контроллер и адресный запуск');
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
    ...(request.invocation !== undefined && { invocation: request.invocation }),
  };
  if (consume && (lookupOnly || !request.invocation || !taskStore.reconcile))
    throw new HttpError(409, 'Нужен адресный допуск v3');
  const result =
    lookupOnly || consume
      ? await taskStore.lookupAdmission(ref, binding)
      : await taskStore.admit(ref, row.devId, {
          ...binding,
          stateVersion: snapshot.stateVersion,
          expiresAt: snapshot.publishedAt + 15000,
        });
  if (consume) {
    if (result.startReceipt?.devId !== row.devId || result.startReceipt.claimIdentity !== claimIdentity)
      throw new HttpError(409, 'Квитанция не совпадает');
    const { launch } = await taskStore.reconcile(
      { ref, action: 'reconcile-launch', method: 'POST', suffix: '' },
      {
        claimIdentity,
        invocation: request.invocation,
        stateVersion: snapshot.stateVersion,
        expiresAt: snapshot.publishedAt + 15000,
      },
    );
    if (launch?.claimIdentity !== claimIdentity || launch.invocation !== request.invocation)
      throw new HttpError(409, 'Запуск не подтверждён');
    return { ...result, launch, apiVersion: 'task-service/v1' };
  }
  return { ...result, apiVersion: 'task-service/v1' };
}

export function validateAdmission(snapshot, workerId, request, now = Date.now()) {
  const { queueId, generation, attempt, project, expectedRev, executorId, profileId } = request ?? {};
  const row = snapshot?.currentByExecutor?.[executorId];
  const instances = snapshot?.instances;
  if (
    !row ||
    !Array.isArray(instances) ||
    !instances.some((i) => i?.id === executorId && i.paused === false) ||
    (request?.invocation !== undefined && !consistentOrdinarySnapshot(snapshot, row, request)) ||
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

// Worker публикует одну попытку в нескольких представлениях с разным набором полей.
function consistentOrdinarySnapshot(snapshot, row, request) {
  const { instances, currentByExecutor, activeByProvider = {}, waiting = [], current } = snapshot;
  const { executorId, queueId, attempt, branch } = request;
  const bounded = request.profileId === 'bounded-docs-review-v1';
  const expectedProvider = executorId === 'main' ? 'nvidia' : 'freellmapi';
  const expectedSlot = executorId === 'main' ? 0 : 1;
  if (
    bounded &&
    (!['main', 'freellmapi'].includes(executorId) ||
      typeof request.note !== 'string' ||
      !request.note.trim() ||
      request.note !== request.note.trim() ||
      request.note.includes('\0') ||
      Buffer.byteLength(request.note) > 1024 ||
      !Number.isSafeInteger(snapshot.stateVersion) ||
      snapshot.stateVersion < 1 ||
      typeof branch !== 'string' ||
      !branch.trim() ||
      branch.trim() !== branch ||
      row.status !== 'running' ||
      row.provider !== expectedProvider ||
      row.attempt?.number !== attempt ||
      row.attempt.branch !== branch ||
      activeByProvider?.[expectedProvider]?.attempt?.branch !== branch ||
      activeByProvider[expectedProvider].queueId !== queueId ||
      activeByProvider[expectedProvider].devId !== row.devId ||
      !instances.some(
        (i) =>
          i?.id === executorId &&
          i.status === 'busy' &&
          i.provider === expectedProvider &&
          i.role === (executorId === 'main' ? 'primary' : 'test') &&
          i.current?.queueId === queueId &&
          i.current.devId === row.devId,
      ))
  )
    return false;
  const overlaps = (x) => x?.devId === row.devId || x?.queueId === queueId;
  const same = (x) => x?.devId === row.devId && x.queueId === queueId;
  const attemptMatches = (x) => x?.number === attempt && (x.branch == null || x.branch === branch);
  const running = (x) =>
    same(x) &&
    x.project === row.project &&
    x.queueGeneration === row.queueGeneration &&
    x.trackerRev === row.trackerRev &&
    x.executorId === executorId &&
    x.executionProfileId === row.executionProfileId &&
    x.attempts === attempt &&
    (x.attempt === undefined || attemptMatches(x.attempt)) &&
    (x.status === undefined || x.status === 'running') &&
    (x.provider === undefined || x.provider === expectedProvider);
  return (
    (bounded || (executorId === 'freellmapi' && request.profileId === 'ordinary-local-code-v1')) &&
    !Array.isArray(currentByExecutor) &&
    Object.keys(currentByExecutor).length < 40 &&
    running(row) &&
    (!overlaps(current) || running(current)) &&
    Array.isArray(waiting) &&
    waiting.length < 100 &&
    !waiting.some(overlaps) &&
    instances.length < 100 &&
    new Set(instances.map((i) => i?.id)).size === instances.length &&
    instances.every(
      (i) =>
        i && (!overlaps(i.current) || (i.id === executorId && same(i.current) && Object.keys(i.current).length === 2)),
    ) &&
    activeByProvider !== null &&
    typeof activeByProvider === 'object' &&
    !Array.isArray(activeByProvider) &&
    Object.keys(activeByProvider).length < 128 &&
    Object.entries(activeByProvider).every(
      ([provider, x]) =>
        !overlaps(x) ||
        (provider === expectedProvider &&
          same(x) &&
          x.provider === provider &&
          x.slot === expectedSlot &&
          x.status === 'running' &&
          attemptMatches(x.attempt)),
    )
  );
}
