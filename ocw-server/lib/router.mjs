/**
 * router.mjs
 *
 * Маршрутизация моделей и исполнителей OpenCode Worker по doc:118 / задача #763.
 *
 * Последовательность (doc:118 / #763):
 *   hard eligibility → качественный профиль роли → оценка utility → резервирование → выполнение → outcome telemetry.
 *
 * Собирает:
 *   1. assessment (пункт 3) — карточка задачи, cache key, сложность, профиль;
 *   2. hardGate (пункт 2) — creds/network/context/tools/vision/harness/provider, свежесть, квота, конкуренция;
 *   3. availability (пункт 1) — матрица model×gateway×executor×taskProfile, capability + availability раздельны;
 *   4. roleQualityProfile (пункт 4) — quality floor + reliability floor + utility U;
 *   5. selectExecutor (пункт 5) — инстанс исполнителя (ресурсы, harness, измеренное время);
 *   6. cooldown (пункт 6) — circuit-breaker/half-open/backoff+jitter/Retry-After;
 *   7. shadow mode / canary / rollback (пункт 7).
 *
 * Статический tier — bootstrap/fallback, не единственный сигнал. Рейтинговый gate не обходится
 * в shadow/canary/live (main и приёмку не обходят).
 *
 * Чистые функции, детерминистичные, без npm-зависимостей.
 */

import { assessTask } from './assessment.mjs';
import { hardGate, quotaPoolReserve } from './gates.mjs';
import { buildMatrix, availableEntries, isEligibleByAvailability } from './availability.mjs';
import { roleQualityProfile, recommendByProfile } from './profiles.mjs';
import { selectExecutor, measuredAcceptedTime } from './executor-select.mjs';
import { canCall } from './cooldown.mjs';
import { deployMode, taskInCanary, gateNotBypassed } from './shadow.mjs';

// ---------------------------------------------------------------- версия policy маршрутизации

export const ROUTING_POLICY_VERSION = 'ocw-routing/v1';

// ---------------------------------------------------------------- маршрутизация задачи

/**
 * Рассчитать маршрут модели и исполнителя для задачи.
 *
 * @param {Object} input
 *   { task, instances, candidates, rating, circuit, quotaPool,
 *     mode, canaryShare, shadowUntil, policyVersion }
 *   task — полная карточка задачи (assessTask).
 *   instances — реестр инстансов исполнителей (selectExecutor).
 *   candidates — кандидаты-модели для recommendByProfile (profiles).
 *   rating — { q, r, s, volume } для выбранной модели.
 *   circuit — состояние circuit-breaker (createCircuit / запись из хранилища).
 *   quotaPool — { poolId, total, reserved, used, resetsAt, minReserve }.
 *   mode — shadow|canary|rollback|live.
 *   canaryShare — 0..1 для canary.
 *   shadowUntil — мс до конца shadow.
 *   policyVersion — версия policy.
 * @returns {Object} маршрут с explain.
 */
export function routeTask({
  task,
  instances = [],
  candidates = [],
  rating = {},
  circuit = null,
  quotaPool = null,
  mode = 'shadow',
  canaryShare = 0,
  shadowUntil = null,
  policyVersion = ROUTING_POLICY_VERSION,
} = {}) {
  const now = Date.now();
  const explain = { steps: [], rejected: [], evidence: {}, fallback: null, warnings: [] };

  // ---- Шаг 1: оценка задачи (пункт 3) ----
  const assessment = assessTask(task, { policyVersion });
  explain.steps.push({
    step: 'assessment',
    ok: true,
    detail: `кэш=${assessment.cacheKey}, сложность=${assessment.complexity}, профиль=${assessment.profile}, готов=${assessment.assessment.ready}`,
  });
  if (assessment.reasons.length) explain.warnings.push(...assessment.reasons);

  // 準备 входных данных для gate/рейтинга по задаче.
  const requires = assessment.requires;
  const taskProfile = assessment.profile;
  const complexity = assessment.complexity;
  const model =
    task.model && typeof task.model === 'string' ? task.model : ((candidates[0] && candidates[0].model) ?? null);

  // ---- Шаг 2: hard gates (пункт 2) ----
  const gateInput = {
    model,
    gateway: task.gateway ?? null,
    executor: task.executor ?? null,
    taskProfile,
    credentials: task.credentials !== false,
    network: task.network !== false,
    contextTokens: task.contextTokens,
    maxContextTokens: task.maxContextTokens,
    visionRequired: requires.includes('vision'),
    supportsVision: task.supportsVision !== false,
    toolsRequired: requires.includes('tools') ? ['execute'] : [],
    supportsTools: task.supportsTools ?? [],
    harnessRequired: task.harnessRequired ?? null,
    supportsHarness: task.supportsHarness ?? null,
    providerBlocked: task.providerBlocked === true,
    fresh: task.fresh !== false,
    freshnessTTL: task.freshnessTTL ?? null,
    measuredAt: task.measuredAt ?? null,
    quotaRemaining: task.quotaRemaining ?? null,
    quotaLimit: task.quotaLimit ?? null,
    quotaResetsAt: task.quotaResetsAt ?? null,
    concurrencyUsed: task.concurrencyUsed ?? 0,
    concurrencyLimit: task.concurrencyLimit ?? null,
    disabledByAdmin: task.disabledByAdmin === true,
    policyVersion,
  };
  const gate = hardGate(gateInput);
  explain.steps.push({
    step: 'hardGate',
    ok: gate.passed,
    verdict: gate.verdict,
    detail: gate.reasons.length ? gate.reasons.join('; ') : 'все ограничения пройдены',
  });

  // Рейтинговый gate не обходится (main и приёмку не обходят).
  const gateNotBypassedRes = gateNotBypassed({
    mode,
    modelEligible: gate.passed,
    gateVerdict: gate.verdict,
  });
  if (!gateNotBypassedRes.allowed) {
    explain.warnings.push(gateNotBypassedRes.reason);
  }

  // ---- Шаг 3: матрица доступности (пункт 1) ----
  const combinations = instances.map((i) => ({
    model,
    gateway: gateInput.gateway,
    executor: i.id,
    taskProfile,
    capabilityInput: gateInput,
    availabilityInput: {
      model,
      gateway: gateInput.gateway,
      executor: i.id,
      taskProfile,
      quotaRemaining: gateInput.quotaRemaining,
      quotaLimit: gateInput.quotaLimit,
      quotaResetsAt: gateInput.quotaResetsAt,
      concurrencyUsed: gateInput.concurrencyUsed,
      concurrencyLimit: gateInput.concurrencyLimit,
      fresh: gateInput.fresh,
      freshnessTTL: gateInput.freshnessTTL,
      measuredAt: gateInput.measuredAt,
      disabledByAdmin: gateInput.disabledByAdmin,
    },
  }));
  const matrix = buildMatrix(combinations, policyVersion);
  const availables = availableEntries(matrix);
  const eligibleByAvailability = matrix.filter((e) => isEligibleByAvailability(e));
  explain.steps.push({
    step: 'availability',
    ok: eligibleByAvailability.length > 0,
    detail: `матрица ${matrix.length} записей, доступных ${eligibleByAvailability.length}`,
  });
  if (availables.length && !eligibleByAvailability.length) {
    explain.warnings.push('есть degraded-модели, но nessuna прошла hard gate к профилю');
  }

  // ---- Шаг 4: качественный профиль роли + utility (пункт 4) ----
  const profileRes = roleQualityProfile({
    model,
    q: rating.q ?? null,
    r: rating.r ?? null,
    s: rating.s ?? null,
    volume: rating.volume ?? null,
    role: taskProfile,
    policyVersion,
    caseResults: task.caseResults,
    externalEvidence: task.externalEvidence,
    target: { model, version: task.version, harness: task.harness, benchmark: task.benchmark },
  });
  explain.steps.push({
    step: 'qualityProfile',
    ok: profileRes.eligible,
    verdict: profileRes.verdict,
    detail: profileRes.reason,
  });

  // ---- Шаг 5: выбор исполнителя (пункт 5) ----
  const executorRes = selectExecutor(instances, {
    model,
    taskProfile,
    complexity,
    harnessVersionRequired: task.harnessVersion ?? null,
    configVersion: task.configVersion ?? null,
    preferredInstanceId: task.preferredInstanceId ?? null,
    excludeInstanceIds: task.excludeInstanceIds ?? [],
  });
  explain.steps.push({
    step: 'executor',
    ok: !!executorRes.selected,
    detail: executorRes.selected
      ? `выбран ${executorRes.selected.id} (${executorRes.explain.selected.reason})`
      : 'нет подходящего исполнителя',
  });

  // ---- Шаг 6: circuit-breaker / cooldown (пункт 6) ----
  let circuitRes = null;
  if (circuit) {
    circuitRes = canCall(circuit, now);
    explain.steps.push({
      step: 'cooldown',
      ok: circuitRes.allowed,
      action: circuitRes.action,
      detail: circuitRes.reason,
    });
  }

  // ---- Резерв общей квоты (атомарно, пункт 6) ----
  let quotaRes = null;
  if (quotaPool) {
    quotaRes = quotaPoolReserve({
      poolId: quotaPool.poolId ?? 'default',
      total: quotaPool.total,
      reserved: quotaPool.reserved,
      used: quotaPool.used,
      resetsAt: quotaPool.resetsAt,
      minReserve: quotaPool.minReserve ?? 0,
      request: quotaPool.request ?? 1,
    });
    explain.steps.push({
      step: 'quota',
      ok: quotaRes.ok,
      detail: quotaRes.reason,
    });
  }

  // ---- Режим внедрения: shadow / canary / rollback / live (пункт 7) ----
  const deploy = deployMode({ mode, canaryShare, shadowUntil, now });
  const inCanary = task.id ? taskInCanary(String(task.id), deploy.share, now) : false;
  const canApply = deploy.mode === 'live' || (deploy.mode === 'canary' && inCanary);
  const routeAllowed =
    gate.passed &&
    profileRes.eligible &&
    !!executorRes.selected &&
    (!circuitRes || circuitRes.allowed) &&
    (!quotaRes || quotaRes.ok) &&
    gateNotBypassedRes.allowed &&
    canApply;

  explain.mode = deploy;
  explain.inCanary = inCanary;
  explain.canApply = canApply;

  // ---- Итоговый маршрут ----
  let selected = null;
  if (routeAllowed) {
    selected = {
      model,
      gateway: gateInput.gateway,
      executor: executorRes.selected ? executorRes.selected.id : null,
      executorName: executorRes.selected ? executorRes.selected.name : null,
      instanceRole: executorRes.selected ? executorRes.selected.role : null,
      taskProfile,
      complexity,
      utility: profileRes.u,
      qualityFloor: profileRes.floors.qlocalLower,
      reliabilityFloor: profileRes.floors.rlower,
      measuredAcceptedTimeMs: executorRes.selected
        ? measuredAcceptedTime(executorRes.selected, taskProfile, complexity)
        : null,
      policyVersion,
    };
  }

  // explain: rejected candidates, evidence/coverage, fallback reason.
  if (candidates.length) {
    const rec = recommendByProfile(candidates, taskProfile, policyVersion);
    explain.rejected = rec.rejected;
    explain.evidence = rec.explain;
  } else {
    explain.rejected = profileRes.eligible ? [] : [{ model, reason: profileRes.reason }];
    explain.evidence = { rejected: [], coverage: profileRes.explain.coverage, fallback: profileRes.explain.fallback };
  }

  if (!routeAllowed) {
    const blockers = [];
    if (!gate.passed) blockers.push(`hard gate: ${gate.reasons.join('; ')}`);
    if (!profileRes.eligible) blockers.push(`качество: ${profileRes.reason}`);
    if (!executorRes.selected) blockers.push('нет подходящего исполнителя');
    if (circuitRes && !circuitRes.allowed) blockers.push(`circuit: ${circuitRes.reason}`);
    if (quotaRes && !quotaRes.ok) blockers.push(`квота: ${quotaRes.reason}`);
    if (!canApply) blockers.push(`режим ${deploy.mode} не применяет маршрут (${deploy.reason})`);
    if (!gateNotBypassedRes.allowed) blockers.push(gateNotBypassedRes.reason);
    explain.fallback = blockers.join('; ') || 'маршрут не определён';
  } else {
    explain.fallback = null;
  }

  return {
    route: selected ? { ...selected, allowed: true } : { allowed: false },
    allowed: routeAllowed,
    model,
    taskProfile,
    complexity,
    assessment,
    gate,
    profile: profileRes,
    executor: executorRes,
    availability: { matrix, available: availables, eligible: eligibleByAvailability },
    circuit: circuitRes,
    quota: quotaRes,
    deploy,
    policyVersion,
    explain,
    computedAt: now,
    reproducible: true,
  };
}
