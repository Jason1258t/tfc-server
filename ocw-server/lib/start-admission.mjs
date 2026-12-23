import { HttpError } from './util.mjs';

const sybilModels = ['sybil/deepseek-ai/DeepSeek-V4.1-Flash-1214', 'sybil/deepseek-ai/DeepSeek-V4.1-Flash-1017'];
const sybilFreeDeadline = Date.parse('2026-12-31T10:00:00Z');
function validSybilRoute(route, executorId, now) {
  return (
    route &&
    Object.keys(route).sort().join(',') === 'freeUntil,model,provider,transport' &&
    route.provider === 'sybil' &&
    sybilModels.includes(route.model) &&
    route.transport === 'opencode' &&
    executorId === 'freellmapi' &&
    Number.isSafeInteger(route.freeUntil) &&
    route.freeUntil <= sybilFreeDeadline &&
    now < route.freeUntil
  );
}
function exactSybilProjection(row, model) {
  return (
    row?.provider === 'sybil' &&
    sybilModels.includes(row.model) &&
    (model === undefined || row.model === model) &&
    row.transport === 'opencode'
  );
}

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
  if (
    ['bounded-docs-review-v1', 'bounded-engineering-v1'].includes(profileId) &&
    (!taskStore.pairedController || !request.invocation)
  )
    throw new HttpError(409, 'Нужен парный контроллер и адресный запуск');
  const row = validateAdmission(snapshot, workerId, request, now);
  const route = profileId === 'bounded-engineering-v1' && request.engineeringScope?.providerRoute;
  const expiresAt = Math.min(snapshot.publishedAt + 15000, route?.freeUntil ?? Infinity);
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
    ...(request.profileId === 'bounded-engineering-v1' && { engineeringScope: request.engineeringScope }),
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
          expiresAt,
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
        expiresAt,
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
    (request?.invocation !== undefined && !consistentOrdinarySnapshot(snapshot, row, request, now)) ||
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
function consistentOrdinarySnapshot(snapshot, row, request, now) {
  const { instances, currentByExecutor, activeByProvider = {}, waiting = [], current } = snapshot;
  const { executorId, queueId, attempt, branch } = request;
  const engineering = request.profileId === 'bounded-engineering-v1';
  const route = engineering && request.engineeringScope?.providerRoute;
  const sybil = route && validSybilRoute(route, executorId, now);
  if (route && !sybil) return false;
  const bounded = request.profileId === 'bounded-docs-review-v1' || engineering;
  const scoped = bounded && Object.hasOwn(snapshot, 'activeByExecutor');
  const expectedProvider = scoped ? row.provider : executorId === 'main' ? 'nvidia' : 'freellmapi';
  const active = scoped ? snapshot.activeByExecutor?.[executorId] : activeByProvider?.[expectedProvider];
  if (
    engineering &&
    (!scoped ||
      expectedProvider !== (sybil ? 'sybil' : 'nvidia') ||
      (sybil && (!exactSybilProjection(row, route.model) || !exactSybilProjection(active, route.model))) ||
      request.engineeringScope?.destinationRef !== 'refs/heads/' + branch)
  )
    return false;
  if (scoped) {
    const map = snapshot.activeByExecutor;
    if (
      !map ||
      Array.isArray(map) ||
      (!['nvidia', 'freellmapi'].includes(expectedProvider) && !sybil) ||
      Object.keys(map).some((k) => !['main', 'freellmapi'].includes(k)) ||
      !activeByProvider ||
      !active
    )
      return false;
    for (const id of ['main', 'freellmapi']) {
      const current = currentByExecutor[id],
        run = map[id];
      if (!current && !run) continue;
      if (
        !run ||
        !current ||
        current.executorId !== id ||
        run.provider !== current.provider ||
        run.slot !== (id === 'main' ? 0 : 1) ||
        run.queueId !== current.queueId ||
        run.devId !== current.devId ||
        run.status !== 'running' ||
        run.attempt?.number !== current.attempt?.number ||
        run.attempt?.branch !== current.attempt?.branch ||
        run.model !== current.model ||
        typeof run.model !== 'string' ||
        !run.model.startsWith(run.provider + '/') ||
        (run.provider === 'sybil' &&
          (id !== 'freellmapi' ||
            current.executionProfileId !== 'bounded-engineering-v1' ||
            !exactSybilProjection(run) ||
            !exactSybilProjection(current))) ||
        !instances.some(
          (i) =>
            i?.id === id &&
            i.status === 'busy' &&
            i.provider === run.provider &&
            i.current?.queueId === run.queueId &&
            i.current.devId === run.devId,
        )
      )
        return false;
      const shared = Object.values(map).filter((a) => a?.provider === run.provider).length > 1;
      const legacy = activeByProvider[run.provider];
      if (
        shared
          ? legacy !== null
          : !legacy ||
            legacy.queueId !== run.queueId ||
            legacy.devId !== run.devId ||
            legacy.slot !== run.slot ||
            legacy.model !== run.model ||
            (run.provider === 'sybil' && !exactSybilProjection(legacy)) ||
            legacy.attempt?.branch !== run.attempt?.branch
      )
        return false;
    }
  }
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
      active?.attempt?.branch !== branch ||
      active.queueId !== queueId ||
      active.devId !== row.devId ||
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
    (x.provider === undefined || x.provider === expectedProvider) &&
    (!sybil || exactSybilProjection(x, route.model));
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
          (!sybil || exactSybilProjection(x, route.model)) &&
          x.slot === expectedSlot &&
          x.status === 'running' &&
          attemptMatches(x.attempt)),
    )
  );
}
