import { engineeringProfile, validEngineeringScope, sybilRouteOpen } from './engineering-scope.mjs';
import { pinnedChecklist } from './ordinary-check-approval.mjs';
import { HttpError } from './util.mjs';
import { createHash } from 'node:crypto';
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const positive = (n) => Number.isSafeInteger(n) && n > 0;

// Источник удерживает исключение до COMMIT. Ссылка на новый объект исключает повтор
// результата предыдущей проверки, даже для той же попытки и фазы.
export function requireLaunchExclusion(
  verify,
  { phase, principal, start, invocation, admissionDigest, stateVersion, expiresAt },
) {
  const binding = Object.freeze({
    phase,
    principal,
    start: Object.freeze({ ...start }),
    invocation,
    admissionDigest,
    stateVersion,
  });
  const conflict = () => {
    throw new HttpError(409, 'Нет свежего подтверждения исключительного запуска');
  };
  const now = Date.now();
  if (
    typeof verify !== 'function' ||
    !positive(stateVersion) ||
    !positive(expiresAt) ||
    expiresAt <= now ||
    expiresAt > now + 15000
  )
    conflict();
  try {
    const proof = verify(binding);
    // Даже отклонённый Promise не должен остановить сервер после отказа.
    if (proof instanceof Promise) proof.catch(() => {});
    const validUntil = proof?.validUntil;
    if (
      proof?.then === undefined &&
      proof?.binding === binding &&
      proof.exclusive === true &&
      positive(validUntil) &&
      validUntil <= now + 15000 &&
      Math.min(expiresAt, validUntil) > Date.now()
    )
      return;
  } catch {
    // Ошибка независимого источника равнозначна отсутствию подтверждения.
  }
  conflict();
}

// Канонический digest сохраняет порядок и представление полей принятого запроса.
export function admissionDigest(id, request, { exclusive = false, pairOwner } = {}) {
  const { queueId, generation, attempt, project, expectedRev, executorId, profileId, branch, note, claimIdentity } =
    request;
  return createHash('sha256')
    .update(
      JSON.stringify([
        Number(id),
        queueId,
        generation,
        attempt,
        project,
        expectedRev,
        executorId,
        profileId,
        branch,
        note,
        ...(exclusive ? [request.invocation] : []),
        ...(pairOwner !== undefined ? [pairOwner, claimIdentity] : []),
        ...(profileId === engineeringProfile
          ? [
              [
                request.engineeringScope?.sourceCommit,
                request.engineeringScope?.repository,
                request.engineeringScope?.destinationRef,
                request.engineeringScope?.scopeSha256,
                ...(request.engineeringScope?.providerRoute
                  ? [
                      [
                        request.engineeringScope.providerRoute.provider,
                        request.engineeringScope.providerRoute.model,
                        request.engineeringScope.providerRoute.transport,
                        request.engineeringScope.providerRoute.freeUntil,
                      ],
                    ]
                  : []),
              ],
            ]
          : []),
      ]),
    )
    .digest('hex');
}

// Только выделенная учётная запись TaskService вправе подтвердить проверку состояния воркера.
export function admittedStart(
  {
    db,
    tx,
    getTask,
    readStartReceipt,
    blockedReasonFor,
    checks,
    setStatus,
    q,
    isWorker,
    principal,
    pair,
    enroll,
    launch,
    exclusive,
    signed,
    verifyAdmissionExclusion,
  },
  id,
  b,
  who,
  lookupOnly = false,
) {
  if (!principal || who.via !== 'key' || who.role !== 'worker' || who.id !== principal)
    throw new HttpError(403, 'Нужен ключ допуска TaskService');
  const {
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
    expiresAt,
    stateVersion,
  } = b;
  if (
    !uuid.test(queueId) ||
    !uuid.test(claimIdentity) ||
    typeof queueId !== 'string' ||
    typeof claimIdentity !== 'string' ||
    ![generation, attempt, expectedRev].every(positive) ||
    (!lookupOnly && ![stateVersion, expiresAt].every(positive)) ||
    !['main', 'freellmapi'].includes(executorId) ||
    typeof profileId !== 'string' ||
    !/^[a-z][a-z0-9-]{0,47}$/.test(profileId) ||
    typeof project !== 'string' ||
    !project ||
    project.length > 40 ||
    (branch !== undefined && (typeof branch !== 'string' || branch.length > 120)) ||
    (note !== undefined && (typeof note !== 'string' || note.length > 2400))
  )
    throw new HttpError(400, 'Неверная привязка запуска');
  const legacyExclusive = executorId === 'freellmapi' && profileId === 'ordinary-local-code-v1';
  const boundedExclusive =
    Boolean(pair) &&
    ['main', 'freellmapi'].includes(executorId) &&
    (profileId === 'bounded-docs-review-v1' ||
      (profileId === engineeringProfile &&
        pair.engineeringScope &&
        validEngineeringScope(b.engineeringScope, b, Number(id)))) &&
    typeof note === 'string' &&
    note.length > 0 &&
    note.trim() === note &&
    !note.includes('\0') &&
    Buffer.byteLength(note, 'utf8') <= 1024;
  if (
    exclusive &&
    (!signed ||
      (!enroll && !(pair && lookupOnly)) ||
      (!legacyExclusive && !boundedExclusive) ||
      typeof b.invocation !== 'string' ||
      !uuid.test(b.invocation))
  )
    throw new HttpError(409, 'Не подтверждён адресный контроллер v3');
  if (
    (profileId === engineeringProfile && (!exclusive || !boundedExclusive)) ||
    (profileId !== engineeringProfile && b.engineeringScope !== undefined)
  )
    throw new HttpError(409, 'Engineering scope unavailable');
  if (
    !lookupOnly &&
    profileId === engineeringProfile &&
    (!sybilRouteOpen(b.engineeringScope) ||
      (b.engineeringScope?.providerRoute && expiresAt > b.engineeringScope.providerRoute.freeUntil))
  )
    throw new HttpError(409, 'Бесплатный допуск Sybil истёк');
  if (!exclusive && b.invocation !== undefined) throw new HttpError(409, 'Режим v3 выключен');
  pair?.match(id, b);
  const controller = pair?.controller ?? who.id;
  const hash = admissionDigest(id, b, { exclusive, pairOwner: pair?.owner });
  return tx(() => {
    if (
      db.prepare("select 1 from sqlite_master where type='table' and name='ordinary_no_start_fence'").get() &&
      db
        .prepare('select 1 from ordinary_no_start_fence where claim=? or invocation=?')
        .get(claimIdentity, b.invocation ?? null)
    )
      throw new HttpError(409, 'Запуск закреплён как невыданный');
    const t = getTask(id);
    const prev = db.prepare('select digest,state_version from task_admissions where identity=?').get(claimIdentity);
    if (prev) {
      if (
        prev.digest !== hash ||
        (pair && (!lookupOnly || stateVersion !== undefined) && prev.state_version !== stateVersion)
      )
        throw new HttpError(409, 'Повтор с другими параметрами');
      pair?.authorize(Number(id), claimIdentity);
      return readStartReceipt(id, claimIdentity, who);
    }
    if (lookupOnly) throw new HttpError(404, 'Квитанция допуска не найдена');
    if (pair && boundedExclusive) {
      const view = checks.view(t);
      if (view.checklistLegacy) throw new HttpError(409, 'Нужны закреплённые пункты проверки');
      pinnedChecklist(pair.criterion, view.checklist);
    }
    launch.available(t.id);
    const now = Date.now();
    if (
      expiresAt <= now ||
      expiresAt > now + 15000 ||
      t.project !== project ||
      t.status !== 'queued' ||
      t.rev !== expectedRev ||
      t.queue_generation !== generation ||
      !t.worker_may_take ||
      t.claim_id ||
      !(isWorker(t.assignee) || t.assignee?.toLowerCase() === 'opencode') ||
      blockedReasonFor(t.id)
    )
      throw new HttpError(409, 'Допуск истёк или постановка изменилась');
    const dynamic =
      db.prepare("select 1 from sqlite_master where type='table' and name='engineering_registration'").get() &&
      db.prepare("select * from engineering_registration where task_id=? and state<>'released'").get(t.id);
    if (dynamic) {
      if (
        dynamic.state !== 'ready' ||
        dynamic.expires_at <= Date.now() ||
        dynamic.claim !== claimIdentity ||
        dynamic.invocation !== b.invocation ||
        dynamic.queue_id !== queueId ||
        dynamic.generation !== generation ||
        dynamic.attempt !== attempt ||
        dynamic.expected_rev !== expectedRev ||
        dynamic.executor_id !== executorId ||
        profileId !== engineeringProfile
      )
        throw new HttpError(409, 'Dynamic admission held');
      db.prepare('insert into engineering_registration_start_marker values(?,?)').run(t.id, claimIdentity);
    }
    const by = 'ocworker';
    checks.migrate(t);
    setStatus(t, 'doing', by, now, { assignee: by, ...(branch !== undefined && { branch }) });
    if (note) q.addNote.run(t.id, by, 'note', note, now);
    const after = getTask(t.id);
    db.prepare('insert or replace into worker_start_receipt values (?,?,?,?,?,?,?,?,?)').run(
      t.id,
      pair?.owner ?? who.id,
      queueId,
      generation,
      attempt,
      claimIdentity,
      project,
      by,
      after.rev,
    );
    db.prepare('insert into task_admissions values(?,?,?,?)').run(claimIdentity, t.id, hash, stateVersion);
    const result = readStartReceipt(t.id, claimIdentity, who);
    enroll?.(t.id, who, result.startReceipt, controller);
    if (exclusive) {
      launch.enroll(result.startReceipt, controller, b.invocation);
      requireLaunchExclusion(verifyAdmissionExclusion, {
        phase: 'start',
        principal: controller,
        start: result.startReceipt,
        invocation: b.invocation,
        admissionDigest: hash,
        stateVersion,
        expiresAt,
      });
    }
    if (dynamic)
      db.prepare('delete from engineering_registration_start_marker where task_id=? and claim=?').run(
        t.id,
        claimIdentity,
      );
    return result;
  }, true);
}
