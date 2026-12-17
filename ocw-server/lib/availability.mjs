/**
 * availability.mjs
 *
 * Матрица доступности моделей OpenCode Worker по doc:118 / задача #763 (пункт 1).
 *
 * Состояния Availability (разделены от Capability):
 *   available      — способна и доступна сейчас (квота ок, не в cooldown, сеть/креды ok).
 *   degraded       — частично доступна (высокая задержка / квота почти исчерпана / часть инструментов).
 *   cooldown       — в охлаждении после сбоя/429/ошибки (circuit-breaker half-open и т.п.).
 *   quota_exhausted — общая/личная квота исчерпана до сброса.
 *   unsupported    — не поддерживает нужный профиль задачи (нет visión/инструментов/галерея).
 *   unverified     — нет измерений качества/надёжности (неизвестное ≠ допуск).
 *   disabled       — отключена админом (статическая блокировка).
 *
 * Capability — может ли модель выполнить задачу (навыки, инструменты, visión, шлюз).
 * Availability — доступна ли сейчас (квота, cooldown, сеть, креды, конкуренция).
 *
 * Каждая запись матрицы: { model, gateway, executor, taskProfile, state, ttl, reason,
 *   capability: {...}, availability: {...}, measuredAt, policyVersion }.
 *
 * Чистые функции, детерминистичные, без npm-зависимостей.
 */

// ---------------------------------------------------------------- состояния доступности

export const AVAILABILITY_STATE = {
  available: 'available',
  degraded: 'degraded',
  cooldown: 'cooldown',
  quotaExhausted: 'quota_exhausted',
  unsupported: 'unsupported',
  unverified: 'unverified',
  disabled: 'disabled',
};

// ---------------------------------------------------------------- причины (статичный набор, расширяемый)

export const AVAILABILITY_REASON = {
  ok: 'ok',
  highLatency: 'высокая задержка ответа',
  lowReliability: 'нижняя граница надёжности ниже порога профиля',
  quotaAlmostExhausted: 'квота почти исчерпана',
  quotaExhausted: 'квота исчерпана',
  circuitOpen: 'цепочка цепей открыта (circuit-breaker)',
  coolingDown: 'в охлаждении после сбоя',
  noCredentials: 'нет учётных данных провайдера/шлюза',
  noNetwork: 'сеть до шлюза недоступна',
  missingTools: 'нет требуемых инструментов задачи',
  missingVision: 'нет поддержки visión задачи',
  missingHarness: 'нет подходящего harness/адаптера',
  providerRestriction: 'ограничение провайдера на модель/задачу',
  contextLimit: 'контекст задачи превышает лимит модели',
  staleData: 'данные качества устарели (истёк TTL свежести)',
  concurrencyLimit: 'все слоты исполнителя заняты',
  adminDisabled: 'отключена администратором',
  noMeasurements: 'нет измерений качества и надёжности',
  insufficientData: 'недостаточно данных для допуска',
  unknownModel: 'модель неизвестна — только ограниченное exploration',
};

// ---------------------------------------------------------------- профили задач (размер/сложность)

export const TASK_PROFILE = {
  interactive: 'interactive',
  code: 'code',
  review: 'review',
  research: 'research',
};

// ---------------------------------------------------------------- capability

/**
 * Capability модели для профиля задачи: может ли она технически выполнить.
 * @param {Object} input
 *   { model, gateway, executor, taskProfile,
 *     visionRequired, toolsRequired, harnessRequired, contextTokens,
 *     supportsVision, supportsTools, supportsHarness, maxContextTokens,
 *     providerBlocked, gatewayDown }
 * @returns {Object} { capable, reasons: string[] }
 */
export function capabilityCheck({
  _model: model,
  _gateway: gateway,
  _executor,
  _taskProfile,
  visionRequired = false,
  toolsRequired = [],
  harnessRequired = null,
  contextTokens = null,
  supportsVision = false,
  supportsTools = [],
  supportsHarness = null,
  maxContextTokens = null,
  providerBlocked = false,
  gatewayDown = false,
} = {}) {
  const reasons = [];

  if (gatewayDown) {
    reasons.push(`шлюз ${gateway ?? '—'} недоступен`);
  }
  if (providerBlocked) {
    reasons.push(`провайдер заблокировал модель ${model ?? '—'}`);
  }
  if (visionRequired && !supportsVision) {
    reasons.push('модель не поддерживает visión, требуется задачей');
  }
  for (const tool of toolsRequired) {
    if (!supportsTools || !supportsTools.includes(tool)) {
      reasons.push(`модель не поддерживает инструмент "${tool}"`);
    }
  }
  if (harnessRequired && supportsHarness !== harnessRequired) {
    reasons.push(`неподходящий harness: требуется ${harnessRequired}, есть ${supportsHarness ?? '—'}`);
  }
  if (contextTokens != null && maxContextTokens != null && contextTokens > maxContextTokens) {
    reasons.push(`контекст ${contextTokens} токенов превышает лимит модели ${maxContextTokens}`);
  }

  return { capable: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------- availability

/**
 * Доступность модели для задачи: квота, cooldown, конкуренция, свежесть, креды/сеть.
 * @param {Object} input
 *   { model, gateway, executor, taskProfile,
 *     quotaRemaining, quotaLimit, quotaResetsAt,
 *     cooldownUntil, cooldownReason,
 *     concurrencyUsed, concurrencyLimit,
 *     fresh, freshnessTTL, measuredAt,
 *     disabledByAdmin,
 *     operationalSuccessRate }   // 0..1 — доля успешных операций (деградация)
 * @returns {Object} { state, ttl, reason, details }
 */
export function availabilityCheck({
  _model,
  _gateway,
  _executor,
  _taskProfile,
  quotaRemaining = null,
  quotaLimit = null,
  quotaResetsAt = null,
  cooldownUntil = null,
  cooldownReason = null,
  concurrencyUsed = 0,
  concurrencyLimit = null,
  fresh = true,
  freshnessTTL = null,
  measuredAt = null,
  disabledByAdmin = false,
  operationalSuccessRate = null,
} = {}) {
  const now = Date.now();

  // 1. Админская блокировка — высший приоритет, без TTL.
  if (disabledByAdmin) {
    return {
      state: AVAILABILITY_STATE.disabled,
      ttl: null,
      reason: AVAILABILITY_REASON.adminDisabled,
      details: { disabledByAdmin: true },
    };
  }

  // 2. Квота исчерпана.
  if (quotaLimit != null && quotaRemaining != null && quotaRemaining <= 0) {
    const ttl = quotaResetsAt != null && quotaResetsAt > now ? quotaResetsAt - now : null;
    return {
      state: AVAILABILITY_STATE.quotaExhausted,
      ttl,
      reason: AVAILABILITY_REASON.quotaExhausted,
      details: { quotaRemaining, quotaLimit, quotaResetsAt, ttl },
    };
  }

  // 3. Cooldown (после сбоя/429/ошибки).
  if (cooldownUntil != null && cooldownUntil > now) {
    return {
      state: AVAILABILITY_STATE.cooldown,
      ttl: cooldownUntil - now,
      reason: cooldownReason ?? AVAILABILITY_REASON.coolingDown,
      details: { cooldownUntil, cooldownReason, ttl: cooldownUntil - now },
    };
  }

  // 4. Конкуренция: все слоты исполнителя заняты.
  if (concurrencyLimit != null && concurrencyLimit >= 1 && concurrencyUsed >= concurrencyLimit) {
    return {
      state: AVAILABILITY_STATE.degraded,
      ttl: null,
      reason: AVAILABILITY_REASON.concurrencyLimit,
      details: { concurrencyUsed, concurrencyLimit },
    };
  }

  // 5. Данные устарели — model считается непроверенной/недостоверной.
  if (!fresh || (freshnessTTL != null && measuredAt != null && now - measuredAt >= freshnessTTL)) {
    return {
      state: AVAILABILITY_STATE.unverified,
      ttl: freshnessTTL != null && measuredAt != null ? Math.max(0, freshnessTTL - (now - measuredAt)) : null,
      reason: AVAILABILITY_REASON.staleData,
      details: { fresh, measuredAt, freshnessTTL },
    };
  }

  // 6. Деградация: высокая задержка или низкая надёжность операций.
  if (operationalSuccessRate != null && operationalSuccessRate < 0.8) {
    return {
      state: AVAILABILITY_STATE.degraded,
      ttl: null,
      reason: AVAILABILITY_REASON.lowReliability,
      details: { operationalSuccessRate },
    };
  }

  // 7. Квота почти исчерпана — degraded (предупреждение, не блокировка).
  if (
    quotaLimit != null &&
    quotaRemaining != null &&
    quotaLimit > 0 &&
    quotaRemaining / quotaLimit <= 0.15 &&
    quotaRemaining > 0
  ) {
    return {
      state: AVAILABILITY_STATE.degraded,
      ttl: quotaResetsAt != null && quotaResetsAt > now ? quotaResetsAt - now : null,
      reason: AVAILABILITY_REASON.quotaAlmostExhausted,
      details: { quotaRemaining, quotaLimit, quotaResetsAt },
    };
  }

  // 8. Иначе — доступна.
  return {
    state: AVAILABILITY_STATE.available,
    ttl: null,
    reason: AVAILABILITY_REASON.ok,
    details: { quotaRemaining, quotaLimit, concurrencyUsed, concurrencyLimit },
  };
}

// ---------------------------------------------------------------- матричная запись

/**
 * Собрать запись матрицы model×gateway×executor×taskProfile.
 * Capability и availability раздельны:unsupported/unverified/unsupported…
 * @param {Object} input
 *   { model, gateway, executor, taskProfile,
 *     capabilityInput, availabilityInput, policyVersion }
 * @returns {Object} запись матрицы
 */
export function matrixEntry({
  model,
  gateway,
  executor,
  taskProfile,
  capabilityInput = {},
  availabilityInput = {},
  policyVersion = 'ocw-routing/v1',
} = {}) {
  const capability = capabilityCheck(capabilityInput);
  const availability = availabilityCheck(availabilityInput);

  // Итоговое состояние: capability блокирует → unsupported; иначе состояние availability.
  let state = availability.state;
  let reason = availability.reason;
  const ttl = availability.ttl;

  if (!capability.capable) {
    state = AVAILABILITY_STATE.unsupported;
    reason = capability.reasons.length ? capability.reasons.join('; ') : AVAILABILITY_REASON.unsupported;
  }

  return {
    model,
    gateway,
    executor,
    taskProfile,
    state,
    ttl,
    reason,
    capability: { capable: capability.capable, reasons: capability.reasons },
    availability: {
      state: availability.state,
      ttl: availability.ttl,
      reason: availability.reason,
      details: availability.details,
    },
    measuredAt: Date.now(),
    policyVersion,
  };
}

// ---------------------------------------------------------------- матрица (multiple entries)

/**
 * Построить матрицу для набора комбинаций model×gateway×executor×taskProfile.
 * @param {Array} combinations — [{model, gateway, executor, taskProfile, capabilityInput, availabilityInput}]
 * @param {string} policyVersion
 * @returns {Array} записей матрицы
 */
export function buildMatrix(combinations = [], policyVersion = 'ocw-routing/v1') {
  return combinations.map((c) =>
    matrixEntry({
      model: c.model,
      gateway: c.gateway,
      executor: c.executor,
      taskProfile: c.taskProfile,
      capabilityInput: c.capabilityInput,
      availabilityInput: c.availabilityInput,
      policyVersion,
    }),
  );
}

// ---------------------------------------------------------------- выбор лучших доступных

/**
 * Отфильтровать матрицу: оставить только available/degraded (неunsupported/unverified/disabled/quota_exhausted/cooldown).
 * @param {Array} entries — записи матрицы
 * @returns {Array} доступные (available, degraded)
 */
export function availableEntries(entries = []) {
  return (entries ?? []).filter(
    (e) => e.state === AVAILABILITY_STATE.available || e.state === AVAILABILITY_STATE.degraded,
  );
}

/**
 * Проверить, разрешена ли модель для роли/задачи (не blocked состояния).
 * @param {Object} entry — запись матрицы
 * @returns {boolean}
 */
export function isEligibleByAvailability(entry) {
  return !!entry && entry.state === AVAILABILITY_STATE.available;
}
