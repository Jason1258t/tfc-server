/**
 * gates.mjs
 *
 * Hard gates допуска модели к задаче по doc:118 / задача #763 (пункт 2).
 *
 * Проверяются перед любой маршрутизацией:
 *   creds — учётные данные провайдера/шлюза presentes и валидны;
 *   network — сеть до шлюза доступна;
 *   context — контекст задачи не превышает лимит модели;
 *   tools — есть требуемые инструменты;
 *   vision — есть visión, если требуется задачей;
 *   harness — подходящий harness/адаптер;
 *   provider — провайдер не блокирует модель/задачу;
 *   freshness — данные качества/надёжности свежие (не истёк TTL);
 *   quota pool — общая квота не исчерпана, резерв доступен;
 *   concurrency — есть свободный слот исполнителя.
 *
 * Неизвестная квота/качество ≠ бесконечности/100: отсутствие данных → gate не пройден
 * (verdict unverified / fail, модель не допускается).
 *
 * Чистые функции, детерминистичные, без npm-зависимостей.
 */

import {
  AVAILABILITY_STATE,
  AVAILABILITY_REASON,
  capabilityCheck,
  availabilityCheck,
  matrixEntry,
} from './availability.mjs';
import { GATE_VERDICT } from './quality.mjs';

// ---------------------------------------------------------------- вердикты gate (переэкспорт из quality.mjs)

export { GATE_VERDICT };

// ---------------------------------------------------------------- hardGate

/**
 * Hard gate модели для задачи: все ограничения должны быть выполнены.
 * @param {Object} input
 *   { model, gateway, executor, taskProfile,
 *     credentials, network, contextTokens, maxContextTokens,
 *     visionRequired, supportsVision,
 *     toolsRequired, supportsTools,
 *     harnessRequired, supportsHarness,
 *     providerBlocked,
 *     fresh, freshnessTTL, measuredAt,
 *     quotaRemaining, quotaLimit, quotaResetsAt,
 *     concurrencyUsed, concurrencyLimit,
 *     disabledByAdmin,
 *     policyVersion }
 * @returns {Object} { passed, verdict, role, gate: {...}, matrixEntry, reasons: string[] }
 */
export function hardGate({
  model,
  gateway,
  executor,
  taskProfile,
  credentials = true,
  network = true,
  contextTokens = null,
  maxContextTokens = null,
  visionRequired = false,
  supportsVision = false,
  toolsRequired = [],
  supportsTools = [],
  harnessRequired = null,
  supportsHarness = null,
  providerBlocked = false,
  fresh = true,
  freshnessTTL = null,
  measuredAt = null,
  quotaRemaining = null,
  quotaLimit = null,
  quotaResetsAt = null,
  concurrencyUsed = 0,
  concurrencyLimit = null,
  disabledByAdmin = false,
  policyVersion = 'ocw-routing/v1',
} = {}) {
  const reasons = [];

  // 1. Админская блокировка.
  if (disabledByAdmin) {
    reasons.push(AVAILABILITY_REASON.adminDisabled);
    return gateResult(false, GATE_VERDICT.fail, { model, gateway, executor, taskProfile }, reasons, {
      state: AVAILABILITY_STATE.disabled,
      reason: AVAILABILITY_REASON.adminDisabled,
    });
  }

  // 2. Учётные данные.
  if (credentials !== true) {
    reasons.push(AVAILABILITY_REASON.noCredentials);
  }

  // 3. Сеть до шлюза.
  if (network !== true) {
    reasons.push(AVAILABILITY_REASON.noNetwork);
  }

  // 4. Провайдер блокирует модель/задачу.
  if (providerBlocked === true) {
    reasons.push(AVAILABILITY_REASON.providerRestriction);
  }

  // 5. Capability: visión, инструменты, harness, контекст.
  const capability = capabilityCheck({
    model,
    gateway,
    executor,
    taskProfile,
    visionRequired,
    supportsVision,
    toolsRequired,
    supportsTools,
    harnessRequired,
    supportsHarness,
    maxContextTokens,
    contextTokens,
    providerBlocked,
    gatewayDown: network !== true,
  });
  for (const r of capability.reasons) reasons.push(r);

  // 6. Доступность: квота, cooldown, конкуренция, свежесть, деградация.
  const availability = availabilityCheck({
    model,
    gateway,
    executor,
    taskProfile,
    quotaRemaining,
    quotaLimit,
    quotaResetsAt,
    cooldownUntil: null, // cooldown Circuit-Managerом передаётся отдельно; здесь — через availabilityInput ниже
    cooldownReason: null,
    concurrencyUsed,
    concurrencyLimit,
    fresh,
    freshnessTTL,
    measuredAt,
    disabledByAdmin,
  });
  // Состояния доступности, которые блокируют hard gate. degraded — предупреждение,
  // не блокировка (модель ещё работает, но квота почти исчерпана / высокая задержка).
  const AVAILABILITY_BLOCKING = new Set([
    AVAILABILITY_STATE.quotaExhausted,
    AVAILABILITY_STATE.cooldown,
    AVAILABILITY_STATE.disabled,
    AVAILABILITY_STATE.unsupported,
    AVAILABILITY_STATE.unverified,
  ]);
  if (AVAILABILITY_BLOCKING.has(availability.state)) {
    reasons.push(availability.reason);
  }

  // Неизвестная квота/качество ≠ бесконечности/100: без данных → не допускаем.
  if (quotaRemaining === null || quotaLimit === null) {
    reasons.push(`Квота неизвестна для ${model ?? 'модели'} — не считаем бесконечной (doc:118, #763 п.2).`);
  }
  if (!fresh || measuredAt === null) {
    reasons.push(
      `Нет свежих измерений качества/надёжности для ${model ?? 'модели'} — неизвестное не равно допуску (doc:118, #763 п.2).`,
    );
  }

  const passed = reasons.length === 0;
  const verdict = passed
    ? GATE_VERDICT.pass
    : !fresh || measuredAt === null
      ? GATE_VERDICT.unverified
      : GATE_VERDICT.fail;

  const entry = matrixEntry({
    model,
    gateway,
    executor,
    taskProfile,
    capabilityInput: {
      model,
      gateway,
      executor,
      taskProfile,
      visionRequired,
      supportsVision,
      toolsRequired,
      supportsTools,
      harnessRequired,
      supportsHarness,
      maxContextTokens,
      contextTokens,
      providerBlocked,
      gatewayDown: network !== true,
    },
    availabilityInput: {
      model,
      gateway,
      executor,
      taskProfile,
      quotaRemaining,
      quotaLimit,
      quotaResetsAt,
      concurrencyUsed,
      concurrencyLimit,
      fresh,
      freshnessTTL,
      measuredAt,
      disabledByAdmin,
    },
    policyVersion,
  });

  return {
    passed,
    verdict,
    role: taskProfile,
    gate: {
      passed,
      verdict,
      reasons,
      checks: {
        credentials: credentials === true,
        network: network === true,
        provider: providerBlocked !== true,
        capability: capability.capable,
        availability: availability.state === AVAILABILITY_STATE.available,
        fresh: fresh === true,
        quotaKnown: quotaRemaining !== null && quotaLimit !== null,
        concurrencyOk: !(concurrencyLimit != null && concurrencyLimit >= 1 && concurrencyUsed >= concurrencyLimit),
      },
    },
    matrixEntry: entry,
    reasons,
  };
}

function gateResult(passed, verdict, key, reasons, entryState) {
  return { passed, verdict, key, reasons, entryState };
}

// ---------------------------------------------------------------- quota pool (общая квота)

/**
 * Общий квотный пул провайдера/шлюза: резерв атомарно, неизвестное ≠ бесконечность.
 * @param {Object} input
 *   { poolId, total, reserved, used, resetsAt, minReserve }
 * @returns {Object} { ok, remaining, reservedAfter, reason }
 */
export function quotaPoolReserve({
  poolId,
  total = null,
  reserved = 0,
  used = 0,
  resetsAt = null,
  minReserve = 0,
  request = 1,
} = {}) {
  const now = Date.now();
  const details = { poolId, total, reserved, used, request };

  if (total === null) {
    return {
      ok: false,
      remaining: null,
      reservedAfter: null,
      reason: `Квотный пул ${poolId}: лимит неизвестен — не резервируем (неизвестное ≠ бесконечность).`,
      details,
    };
  }

  const available = total - reserved - used;
  if (!Number.isFinite(available) || available < 0) {
    return {
      ok: false,
      remaining: Math.max(0, available),
      reservedAfter: reserved,
      reason: `Квотный пул ${poolId}: исчерпан (осталось ${Math.max(0, available)}).`,
      details: { ...details, available },
    };
  }

  const resetsIn = resetsAt != null && resetsAt > now ? resetsAt - now : null;

  // Резервируем атомарно: оставляем minReserve на不可предвиденное.
  if (available - request < minReserve) {
    return {
      ok: false,
      remaining: available,
      reservedAfter: reserved,
      reason: `Квотный пул ${poolId}: недостаточно для резерва ${request} при минимуме ${minReserve} (осталось ${available}, сброс через ${resetsIn != null ? Math.round(resetsIn / 1000) : '?'} с).`,
      details: { ...details, available, resetsIn },
    };
  }

  return {
    ok: true,
    remaining: available - request,
    reservedAfter: reserved + request,
    reason: 'ok',
    details: { ...details, available, resetsIn, reservedAfter: reserved + request },
  };
}
