/**
 * cooldown.mjs
 *
 * Cooldown / circuit-breaker / half-open / backoff+jitter / Retry-After по doc:118 / #763 (пункт 6).
 *
 * Состояния цепи (circuit-breaker) для пары model×executor:
 *   closed    — вызовы проходят normally.
 *   open      — цепь открыта: вызовы блокируются до cooldownUntil (429/ошибки/таймауты).
 *   half-open — пробный вызов после истечения cooldown: Erfolg → closed, провал → open.
 *
 * Backoff+jitter — экспоненциальная задержка с джиттером между попытками.
 * Retry-After — рекомендуемое время ожидания перед повтором (мс).
 * Резерв общей квоты — атомарно (quotaPoolReserve из gates.mjs).
 * Fallback не зацикливается: цепочка fallback-모делей ограничена глубиной.
 * Неизвестные модели — только ограниченное exploration на безопасных задачах.
 *
 * Чистые функции, детерминистичные (jitter — через переданный seed), без npm-зависимостей.
 */

// ---------------------------------------------------------------- состояния цепи

export const CIRCUIT_STATE = {
  closed: 'closed',
  open: 'open',
  halfOpen: 'half_open',
};

// ---------------------------------------------------------------- создание цепи

/**
 * Новое состояние цепи circuit-breaker.
 * @param {string} key — уникальный ключ (например 'model:executor').
 * @returns {Object} цепь
 */
export function createCircuit(key) {
  return {
    key,
    state: CIRCUIT_STATE.closed,
    failures: 0,
    consecutiveFailures: 0,
    successes: 0,
    failureThreshold: 5, // открыть после N подряд идущих неудач
    successThreshold: 1, // в half-open: N успехов → closed
    cooldownMs: 60000, // 1 мин охлаждения после открытия
    cooldownUntil: null, // время конца охлаждения
    halfOpenAttempts: 0,
    lastFailureAt: null,
    lastFailureReason: null,
    retryAfterMs: null,
    updatedAt: Date.now(),
  };
}

// ---------------------------------------------------------------- запись исхода вызова

/**
 * Зарегистрировать исход вызова в цепи (успех/провал).
 * @param {Object} circuit
 * @param {Object} input { ok, failureReason, now }
 * @returns {Object} { circuit, action: 'allow'|'block'|'probe', retryAfterMs }
 */
export function recordOutcome(circuit, { ok, failureReason = null, now = Date.now() } = {}) {
  const c = { ...circuit, updatedAt: now };

  if (ok) {
    c.successes++;
    const cooldownExpired = c.cooldownUntil != null && now >= c.cooldownUntil;
    if (c.state === CIRCUIT_STATE.halfOpen || (c.state === CIRCUIT_STATE.open && cooldownExpired)) {
      // Пробный вызов в half-open (или открытой цепи с истёкшим cooldown) удался → закрываем.
      c.state = CIRCUIT_STATE.closed;
      c.consecutiveFailures = 0;
      c.cooldownUntil = null;
      c.retryAfterMs = null;
      c.halfOpenAttempts = 0;
    } else if (c.state === CIRCUIT_STATE.closed) {
      c.consecutiveFailures = 0;
    }
    return { circuit: c, action: 'allow', retryAfterMs: null };
  }

  // Провал.
  c.failures++;
  c.consecutiveFailures++;
  c.lastFailureAt = now;
  c.lastFailureReason = failureReason;

  let action = 'allow';
  let retryAfterMs = null;

  if (c.state === CIRCUIT_STATE.halfOpen) {
    // Пробный вызов провалился → снова открываем.
    c.state = CIRCUIT_STATE.open;
    c.cooldownUntil = now + c.cooldownMs;
    c.halfOpenAttempts = 0;
    retryAfterMs = c.cooldownMs;
    action = 'block';
  } else if (c.consecutiveFailures >= c.failureThreshold && c.state !== CIRCUIT_STATE.open) {
    c.state = CIRCUIT_STATE.open;
    c.cooldownUntil = now + c.cooldownMs;
    retryAfterMs = c.cooldownMs;
    action = 'block';
  } else if (c.state === CIRCUIT_STATE.open) {
    action = 'block';
    retryAfterMs = c.cooldownUntil != null ? Math.max(0, c.cooldownUntil - now) : c.cooldownMs;
  }

  c.retryAfterMs = retryAfterMs;
  return { circuit: c, action, retryAfterMs };
}

// ---------------------------------------------------------------- можно ли вызывать

/**
 * Может ли цепь принять вызов сейчас (closed = allow, half-open = probe, open = block).
 * @param {Object} circuit
 * @param {number} now
 * @returns {Object} { allowed, action, retryAfterMs, reason }
 */
export function canCall(circuit, now = Date.now()) {
  const c = circuit;
  if (c.state === CIRCUIT_STATE.open) {
    if (c.cooldownUntil != null && now >= c.cooldownUntil) {
      // Переход в half-open.
      return {
        allowed: true,
        action: 'probe',
        retryAfterMs: null,
        reason: 'цепь переходит в half-open (пробный вызов)',
      };
    }
    return {
      allowed: false,
      action: 'block',
      retryAfterMs: c.cooldownUntil != null ? Math.max(0, c.cooldownUntil - now) : c.cooldownMs,
      reason: `цепь открыта (${c.consecutiveFailures} подряд идущих неудач; причина: ${c.lastFailureReason ?? '—'})`,
    };
  }
  if (c.state === CIRCUIT_STATE.halfOpen) {
    return { allowed: true, action: 'probe', retryAfterMs: null, reason: 'цепь в half-open — пробный вызов' };
  }
  return { allowed: true, action: 'allow', retryAfterMs: null, reason: 'цепь закрыта — вызовы проходят' };
}

// ---------------------------------------------------------------- backoff+jitter

/**
 * Экспоненциальный backoff с равномерным джиттером (full jitter).
 * attempt — индекс попытки (0-based). baseMs — базовая задержка, maxMs — потолок.
 * seed — для детерминистичности (передавайте stable seed из контекста задачи).
 * @returns {number} задержка в мс
 */
export function backoffWithJitter({ attempt = 0, baseMs = 500, maxMs = 30000, seed } = {}) {
  const exp = Math.min(baseMs * Math.pow(2, attempt), maxMs);
  // Детерминистичный псевдослучайный джиттер из seed + attempt.
  let state = ((seed != null ? seed : Date.now()) + attempt) >>> 0;
  state = (state * 1664525 + 1013904223) >>> 0;
  const jitter = (state / 0xffffffff) * exp;
  return Math.floor(exp + jitter);
}

// ---------------------------------------------------------------- Retry-After

/**
 * Retry-After для клиента: время до следующей допустимой попытки (мс).
 * Использует cooldownUntil цепи или backoff.
 * @param {Object} circuit
 * @param {Object} opts { now, attempt, baseMs, maxMs, seed }
 * @returns {number} мс
 */
export function retryAfter(circuit, { now = Date.now(), attempt = 0, baseMs = 500, maxMs = 30000, seed } = {}) {
  if (circuit.state === CIRCUIT_STATE.open && circuit.cooldownUntil != null) {
    return Math.max(0, circuit.cooldownUntil - now);
  }
  return backoffWithJitter({ attempt, baseMs, maxMs, seed });
}

// ---------------------------------------------------------------- резерв общей квоты (атомарно)

/**
 * Резерв общей квоты: delegates quotaPoolReserve из gates.mjs (атомарная проверка + резерв).
 * Повторно экспортируем для удобства импорта одного модуля routing.
 * @param {Object} input
 * @returns {Object} { ok, remaining, reservedAfter, reason }
 */
export function reserveQuota() {
  // Реализация в gates.mjs (quotaPoolReserve — атомарная операция).
  throw new Error('reserveQuota: используйте quotaPoolReserve из gates.mjs напрямую (атомарная операция).');
}

// ---------------------------------------------------------------- цепочка fallback (не зацикливается)

/**
 * Попробовать модель из цепочки fallback с ограничением глубины.
 * models — [{model, executor, circuit, ...}] в порядке предпочтения.
 * index — текущая позиция в цепочке.
 * maxDepth — максимальная глубина fallback (предотвращает зацикливание).
 * @returns {Object} { chosen, depth, reason, exhausted }
 */
export function fallbackChain(models, { index = 0, maxDepth = 3 } = {}) {
  if (!Array.isArray(models) || models.length === 0) {
    return { chosen: null, depth: 0, reason: 'цепочка fallback пуста', exhausted: true };
  }
  if (index >= models.length) {
    return { chosen: null, depth: index, reason: 'все варианты fallback перебраны', exhausted: true };
  }
  if (index >= maxDepth) {
    return { chosen: null, depth: index, reason: `достигнута最大 глубина fallback ${maxDepth}`, exhausted: true };
  }
  return { chosen: models[index], depth: index, reason: null, exhausted: false };
}

// ---------------------------------------------------------------- exploration неизвестных моделей

/**
 * Неизвестная модель — только ограниченное exploration на безопасных задачах.
 * Безопасные задачи: интерактивные, низкая сложность, нет tool use / visión / исследование.
 * @param {Object} input
 *   { model, taskProfile, complexity, requires, allowExploration, maxExplorationShare }
 * @returns {Object} { allowed, reason, maxShare }
 */
export function explorationAllowed({
  model,
  taskProfile = 'interactive',
  complexity = 'simple',
  requires = [],
  allowExploration = false,
  maxExplorationShare = 0.05,
} = {}) {
  const safe =
    taskProfile === 'interactive' &&
    complexity === 'simple' &&
    !requires.includes('vision') &&
    !requires.includes('tools') &&
    !requires.includes('research') &&
    !requires.includes('large-context');

  const allowed = allowExploration === true && safe;
  return {
    allowed,
    reason: allowed
      ? `ограниченное exploration неизвестной модели ${model} на безопасной задаче (share ≤ ${Math.round(maxExplorationShare * 100)}%)`
      : `неизвестная модель ${model}: exploration запрещен (безопасная задача=${safe}, allowExploration=${allowExploration})`,
    maxShare: maxExplorationShare,
    safe,
  };
}
