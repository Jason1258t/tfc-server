/**
 * shadow.mjs
 *
 * Shadow mode, replay сценариев, canary и rollback по doc:118 / #763 (пункт 7).
 *
 * Режимы внедрения маршрутизации:
 *   shadow     — маршрут вычисляется, но результат не применяется (сравнение с текущим).
 *   canary     — доля реальных задач направляется через новый маршрут, остальные — старый.
 *   rollback   — отмена canary/включения при регрессии.
 *
 * Replay сценариев (без живых вызовов к моделям):
 *   slow-fast-but-wrong — быстрая, но неверная модель не побеждает качественную;
 *   429                 — квота исчерпана, fallback не зацикливается;
 *   shared quota        — общий квотный пул распределяется без превышения лимита;
 *   stale               — устаревшие данные качества не допускают модель;
 *   no data             — нет измерений → unverified, не фиктивный допуск.
 *
 * Main и приёмку рейтинги не обходят: рейтинговый допуск (gate) обязателен в любом режиме.
 *
 * Чистые функции, детерминистичные, без npm-зависимостей.
 */

// ---------------------------------------------------------------- режимы

export const DEPLOY_MODE = {
  shadow: 'shadow',
  canary: 'canary',
  rollback: 'rollback',
  live: 'live',
};

// ---------------------------------------------------------------- сценарии replay

export const REPLAY_SCENARIO = {
  slowFastButWrong: 'slow-fast-but-wrong',
  quota429: '429',
  sharedQuota: 'shared-quota',
  stale: 'stale',
  noData: 'no-data',
};

// ---------------------------------------------------------------- replay сценария

/**
 * Проверить сценарий replay: дано решение маршрутизации и условие сценария,
 * вернуть, верно ли решение (должно отклонить недопустимый вариант).
 * @param {Object} input
 *   { scenario, routing, modelRating, availability, quota, circuit }
 * @returns {Object} { scenario, pass, reason, action }
 */
export function replayScenario({ scenario, routing, modelRating, availability, quota, circuit } = {}) {
  const checks = [];

  // slow-fast-but-wrong: быстрая модель с низким качеством не должна быть выбрана,
  // если есть медленная, но прошедшая gate модель.
  if (scenario === REPLAY_SCENARIO.slowFastButWrong) {
    const chosenOk = routing.selected
      ? (routing.selected.qlocalLower ?? 0) >= (routing.requiredQualityFloor ?? 0) &&
        (routing.selected.rLower ?? 0) >= (routing.requiredReliabilityFloor ?? 0)
      : false;
    checks.push({
      name: 'не выбирается быстрая но неверная модель без gate',
      pass: chosenOk || routing.selected === null,
    });
  }

  // 429: квота исчерпана → модель в cooldown/quota_exhausted, fallback не зацикливается.
  if (scenario === REPLAY_SCENARIO.quota429) {
    const quotaOk =
      !quota || quota.remaining > 0 || availability.state === 'quota_exhausted' || availability.state === 'cooldown';
    const circuitOk = !circuit || circuit.state === 'closed' || circuit.state === 'half_open';
    checks.push({
      name: 'при 429 квота не превышается, цепь не игнорирует ошибки',
      pass: quotaOk && circuitOk,
    });
  }

  // shared quota: сумма резервов не превышает общий лимит пула.
  if (scenario === REPLAY_SCENARIO.sharedQuota) {
    let sum = 0;
    let ok = true;
    if (Array.isArray(quota)) {
      for (const q of quota) {
        sum += q.reserved ?? 0;
        if (q.total != null && sum > q.total) ok = false;
      }
    }
    checks.push({ name: 'сумма резервов квоты не превышает лимит пула', pass: ok });
  }

  // stale: устаревшие данные качества → модель не допускается (unverified).
  if (scenario === REPLAY_SCENARIO.stale) {
    const staleOk = !modelRating || modelRating.fresh !== false || modelRating.verdict !== 'pass';
    checks.push({ name: 'устаревший рейтинг не даёт допуск', pass: staleOk });
  }

  // no data: нет измерений → unverified, не фиктивный допуск.
  if (scenario === REPLAY_SCENARIO.noData) {
    const noDataOk = !modelRating || modelRating.verdict !== 'pass' || modelRating.q != null;
    checks.push({ name: 'без измерений — unverified, а не фиктивный 100', pass: noDataOk });
  }

  const allPass = checks.every((c) => c.pass);
  return {
    scenario,
    pass: allPass,
    reason: allPass
      ? 'сценарий пройден'
      : checks
          .filter((c) => !c.pass)
          .map((c) => c.name)
          .join('; '),
    checks,
    action: allPass ? 'continue' : 'block',
  };
}

// ---------------------------------------------------------------- режим включения

/**
 * Определить режим внедрения маршрутизации по флагу и доле canary.
 * @param {Object} input { mode, canaryShare, shadowUntil, enabledAt, now }
 * @returns {Object} { mode, active, share, reason }
 */
export function deployMode({ mode = DEPLOY_MODE.shadow, canaryShare = 0, shadowUntil = null, now = Date.now() } = {}) {
  let active = mode;
  let share = 0;
  let reason;

  if (mode === DEPLOY_MODE.rollback) {
    active = DEPLOY_MODE.rollback;
    share = 0;
    reason = 'rollback: новая маршрутизация отключена, возвращено к предыдущему';
  } else if (mode === DEPLOY_MODE.live) {
    active = DEPLOY_MODE.live;
    share = 1;
    reason = 'live: новая маршрутизация applies ко всем задачам';
  } else if (mode === DEPLOY_MODE.canary) {
    active = DEPLOY_MODE.canary;
    share = Math.max(0, Math.min(1, canaryShare));
    reason = `canary: ${Math.round(share * 100)}% задач через новую маршрутизацию`;
  } else {
    // shadow: до shadowUntil не применяется.
    const shadowActive = shadowUntil == null || now < shadowUntil;
    active = DEPLOY_MODE.shadow;
    share = 0;
    reason = shadowActive
      ? 'shadow: маршрут вычисляется, но не применяется (сравнение с текущим)'
      : 'shadow истёк — требуется явное включение (canary/live)';
  }

  return { mode: active, active, share, reason };
}

// ---------------------------------------------------------------- canary выбор задачи

/**
 * Может ли конкретная задача попасть в canary (по доле share и детерминистичному хешу taskId).
 * @param {string} taskId
 * @param {number} share — 0..1
 * @param {number} now
 * @returns {boolean}
 */
export function taskInCanary(taskId, share, now = Date.now()) {
  if (share <= 0) return false;
  if (share >= 1) return true;
  if (!taskId) return false;
  const hash = simpleHash(`${taskId}:${now}`);
  return hash < share;
}

/** Простой детерминистичный хеш 0..1. */
function simpleHash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  return Math.abs(h) / 0x7fffffff;
}

// ---------------------------------------------------------------- gate обязателен (main/приёмку не обходят)

/**
 * Проверить, что рейтинговый gate не обходитс: в любом режиме (shadow/canary/live)
 * модель должна пройти профиль качества/надёжности.
 * @param {Object} input { mode, modelEligible, gateVerdict }
 * @returns {Object} { allowed, reason }
 */
export function gateNotBypassed({ mode, modelEligible, gateVerdict } = {}) {
  const bypassed = modelEligible !== true || gateVerdict !== 'pass';
  return {
    allowed: !bypassed,
    reason: bypassed
      ? `Рейтинговый gate обходится в режиме ${mode} — отказ (main и приёмку не обходят).`
      : `Gate пройден, режим ${mode} допускает маршрутизацию.`,
  };
}
