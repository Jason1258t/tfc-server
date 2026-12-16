/**
 * ratings.mjs
 *
 * Вычисление рейтингов моделей OpenCode Worker по doc:118 / задача #675 (подзадача 1).
 *
 * Функции:
 *   computeR(physicalCalls, opts) — надёжность (стабильность) по физическим API-вызовам.
 *   computeS({latency, tps, d, anchors, opts}) — скорость по формуле S(r)=0.4·L+0.3·T+0.3·D.
 *   computeVolume(calls, sessions, attempts, tokens, duration, opts) — объём и эффективность.
 *   computeFreshness(measuredAt, ttlMs, now) — свежесть измерений.
 *   computeRatingSummary({...}) — versioned summary Q/R/S.
 *
 * Чистые функции, детерминистичные, без Supabase в вычислениях.
 * node: только, без npm-зависимостей.
 */

import { wilsonLowerBound } from './quality.mjs';

// Статусы рейтингов (doc:118).
export const RATING_STATUS = {
  measured: 'measured',
  provisional: 'provisional',
  insufficient: 'insufficient',
  stale: 'stale',
};

// Минимальное число вызовов для надёжного измерения (doc:118).
export const MIN_CALLS_FOR_MEASURED = 30;
export const MIN_CALLS_FOR_PROVISIONAL = 10;

// Версия policy по умолчанию (воспроизводимость вывода).
export const DEFAULT_POLICY_VERSION = 'ocw-rating/v1';

// Веса скорости S(r) = 0.4·L + 0.3·T + 0.3·D (doc:118).
export const SPEED_WEIGHTS = { latency: 0.4, tps: 0.3, d: 0.3 };

// Начальные anchors по doc:118.
// first answer: good=2с, bad=20с (lower-is-better); endToEndTPS: good=40, bad=5 (higher-is-better).
export const DEFAULT_ANCHORS = {
  firstAnswer: { good: 2, bad: 20 },
  endToEndTPS: { good: 40, bad: 5 },
  // D anchors — по размеру/приёмке задачи; без данных компонент отсутствует.
};

// ---------------------------------------------------------------- свежесть

/**
 * Свежесть измерения.
 * fresh = now − measuredAt < ttlMs; иначе stale.
 * measuredAt=null → insufficient.
 *
 * @param {number|null} measuredAt — время измерения, мс.
 * @param {number|null} ttlMs — время жизни, мс.
 * @param {number|null} now — текущее время, мс (по умолчанию Date.now()).
 * @returns {Object} { fresh, stale, status (fresh|stale|insufficient), validUntil }
 */
export function computeFreshness(measuredAt, ttlMs, now) {
  const current = Number.isFinite(now) ? now : Date.now();
  const ttl = Number.isFinite(ttlMs) ? ttlMs : null;

  if (measuredAt == null || !Number.isFinite(measuredAt)) {
    return {
      fresh: false,
      stale: true,
      status: RATING_STATUS.insufficient,
      validUntil: null,
    };
  }

  const validUntil = ttl !== null ? measuredAt + ttl : null;
  const fresh = validUntil !== null && current - measuredAt < ttl;
  const stale = validUntil === null || !fresh;
  const status = fresh ? RATING_STATUS.fresh : validUntil === null ? RATING_STATUS.insufficient : RATING_STATUS.stale;

  return { fresh, stale, status, validUntil };
}

// ---------------------------------------------------------------- надёжность (R)

/**
 * Надёжность по физическим API-вызовам (doc:118, «Стабильность и скорость как рейтинги»).
 *
 * Rapi = 100 · успешные физические вызовы / валидные физические вызовы.
 * 429 (перегрузка), 5xx, timeout, disconnect — неудачи.
 * 401 / невалидный ключ / исчерпание нашей жёсткой квоты — состояние endpoint/config,
 * не в Rapi (оставляются в operational success rate отдельно).
 *
 * Rlower — Wilson 95% lower bound по физическим вызовам, n≥30 (wilsonLowerBound из quality.mjs).
 * При n<30 — Rlower=null, статус insufficient/provisional.
 *
 * @param {Array<{status, ok, timeout, disconnect, invalidKey, quotaExhausted}>} physicalCalls
 *   Физические вызовы. status — HTTP-статус; ok — признак успеха (если absent — выводится из status).
 *   invalidKey/quotaExhausted — флаги состояния endpoint/config (не считаются в Rapi).
 * @param {object} opts — { policyVersion, measuredAt, ttlMs, now }
 *   measuredAt/ttlMs/now — мс, для расчёта validUntil и статуса stale.
 * @returns {Object} { rapi, rlower, n, coverage, ci: {lower}, status, measuredAt, validUntil, policyVersion }
 */
export function computeR(physicalCalls, { policyVersion = DEFAULT_POLICY_VERSION, measuredAt, ttlMs, now } = {}) {
  const calls = (physicalCalls ?? []).filter((c) => c && typeof c === 'object');
  const n = calls.length;

  let successful = 0;
  let valid = 0; // валидные вызовы (не состояние endpoint/config)

  for (const c of calls) {
    const status = Number.isFinite(c.status) ? c.status : null;
    const invalidKey = c.invalidKey === true;
    const quotaExhausted = c.quotaExhausted === true;

    // Состояние endpoint/config — не считается в Rapi (но остаётся в operational success rate отдельно).
    if (invalidKey || quotaExhausted || status === 401) {
      continue;
    }

    valid++;
    const ok = c.ok !== undefined ? c.ok : status >= 200 && status < 300;
    // 429, 5xx, timeout, disconnect — неудачи.
    const isFailure =
      !ok || status === 429 || (status != null && status >= 500) || c.timeout === true || c.disconnect === true;
    if (!isFailure) successful++;
  }

  const rapi = valid > 0 ? (100 * successful) / valid : null;
  const coverage = valid > 0 && n > 0 ? valid / n : 0;

  let rlower = null;
  let baseStatus;
  if (n >= MIN_CALLS_FOR_MEASURED) {
    rlower = wilsonLowerBound(successful, n);
    baseStatus = RATING_STATUS.measured;
  } else if (n >= MIN_CALLS_FOR_PROVISIONAL) {
    baseStatus = RATING_STATUS.provisional;
  } else {
    baseStatus = RATING_STATUS.insufficient;
  }

  // Свежесть: stale если validUntil прошло.
  const current = Number.isFinite(now) ? now : Date.now();
  const ttl = Number.isFinite(ttlMs) ? ttlMs : null;
  const validUntil = measuredAt != null && ttl !== null ? measuredAt + ttl : null;
  const isStale = validUntil !== null && current >= validUntil;
  const status = isStale ? RATING_STATUS.stale : baseStatus;

  return {
    rapi: rapi !== null ? Math.round(rapi * 100) / 100 : null,
    rlower: rlower !== null ? Math.round(rlower * 10000) / 10000 : null,
    n,
    coverage: Math.round(coverage * 100) / 100,
    ci: { lower: rlower },
    status,
    measuredAt: measuredAt != null && Number.isFinite(measuredAt) ? measuredAt : null,
    validUntil,
    policyVersion,
  };
}

// ---------------------------------------------------------------- скорость (S)

/**
 * Нормализация lower-is-better: f(x)=100·clamp((bad−x)/(bad−good),0,1).
 * @param {number|null} x
 * @param {number} good
 * @param {number} bad
 * @returns {number|null}
 */
function normalizeLowerBetter(x, good, bad) {
  if (x == null || !Number.isFinite(x)) return null;
  if (!Number.isFinite(good) || !Number.isFinite(bad) || bad <= good) return null;
  return 100 * Math.max(0, Math.min(1, (bad - x) / (bad - good)));
}

/**
 * Нормализация higher-is-better: g(x)=100·clamp((x−bad)/(good−bad),0,1).
 * @param {number|null} x
 * @param {number} good
 * @param {number} bad
 * @returns {number|null}
 */
function normalizeHigherBetter(x, good, bad) {
  if (x == null || !Number.isFinite(x)) return null;
  if (!Number.isFinite(good) || !Number.isFinite(bad) || good <= bad) return null;
  return 100 * Math.max(0, Math.min(1, (x - bad) / (good - bad)));
}

/**
 * Скорость по formule S(r)=0.4·L+0.3·T+0.3·D (doc:118).
 * L — first-answer latency (lower-is-better), T — endToEndTPS (higher-is-better),
 * D — прогноз времени до принятого результата (lower-is-better).
 * Нормализация по фиксированным good/bad anchors профиля, а не по текущему min/max каталога.
 * Без данных компонент отсутствует, веса нормируются, coverage снижается.
 *
 * @param {Object} input — { latency, tps, d, anchors }
 *   latency — мс first-answer; tps — endToEndTPS; d — мс прогноза (lower-is-better).
 *   anchors — { firstAnswer:{good,bad}, endToEndTPS:{good,bad}, d?:{good,bad} }.
 * @param {object} opts — { policyVersion }
 * @returns {Object} { s, l, t, d, coverage, status, policyVersion }
 */
export function computeS({ latency, tps, d, anchors }, { policyVersion = DEFAULT_POLICY_VERSION } = {}) {
  const a = anchors && typeof anchors === 'object' ? anchors : DEFAULT_ANCHORS;

  const fa = a.firstAnswer ?? { good: DEFAULT_ANCHORS.firstAnswer.good, bad: DEFAULT_ANCHORS.firstAnswer.bad };
  const tp = a.endToEndTPS ?? { good: DEFAULT_ANCHORS.endToEndTPS.good, bad: DEFAULT_ANCHORS.endToEndTPS.bad };
  const dAnchor = a.d;

  // latency и d передаются в мс; anchors firstAnswer/d заданы в секундах (doc:118) — приводим к секундам.
  const latencySec = latency != null ? latency / 1000 : null;
  const dSec = d != null ? d / 1000 : null;

  const l = normalizeLowerBetter(latencySec, fa.good, fa.bad);
  const t = normalizeHigherBetter(tps, tp.good, tp.bad);
  const dScore = dSec != null && dAnchor ? normalizeLowerBetter(dSec, dAnchor.good, dAnchor.bad) : null;

  const weights = SPEED_WEIGHTS;
  let weightedSum = 0;
  let weightSum = 0;
  let present = 0;

  if (l !== null) {
    present++;
    weightedSum += weights.latency * l;
    weightSum += weights.latency;
  }
  if (t !== null) {
    present++;
    weightedSum += weights.tps * t;
    weightSum += weights.tps;
  }
  if (dScore !== null) {
    present++;
    weightedSum += weights.d * dScore;
    weightSum += weights.d;
  }

  const s = weightSum > 0 ? weightedSum / weightSum : null;
  const coverage = present / 3;

  let status;
  if (s === null) {
    status = RATING_STATUS.insufficient;
  } else if (coverage < 1) {
    status = RATING_STATUS.provisional;
  } else {
    status = RATING_STATUS.measured;
  }

  return {
    s: s !== null ? Math.round(s * 100) / 100 : null,
    l: l !== null ? Math.round(l * 100) / 100 : null,
    t: t !== null ? Math.round(t * 100) / 100 : null,
    d: dScore !== null ? Math.round(dScore * 100) / 100 : null,
    coverage: Math.round(coverage * 100) / 100,
    status,
    policyVersion,
  };
}

// ---------------------------------------------------------------- объём и эффективность (Volume)

/**
 * Пороговые значения для нормировки метрик объёма (фиксированные, детерминистичные).
 * Используются только для перевода сырых значений в скор 0-100; не являются ограничениями.
 */
const VOLUME_CAPS = {
  calls: 10000,
  sessions: 1000,
  attempts: 10000,
  tokens: 1000000,
  durationMs: 24 * 60 * 60 * 1000,
};

/**
 * Объём и эффективность (doc:118, группа «Объём и эффективность»).
 * Нормированный скор 0-100 из наличия и величины метрик. Нет данных — null, не 0.
 *
 * @param {number|null} calls — число вызовов.
 * @param {number|null} sessions — число сессий.
 * @param {number|null} attempts — число попыток.
 * @param {object|null} tokens — { tokensIn, tokensOut } или { in, out }.
 * @param {number|null} duration — длительность, мс.
 * @param {object} opts — { policyVersion }
 * @returns {Object} { volume, calls, sessions, attempts, tokensIn, tokensOut, durationMs, cost, coverage, status, policyVersion }
 */
export function computeVolume(
  calls,
  sessions,
  attempts,
  tokens,
  duration,
  { policyVersion = DEFAULT_POLICY_VERSION } = {},
) {
  const tokensIn =
    tokens && Number.isFinite(tokens.tokensIn)
      ? tokens.tokensIn
      : tokens && Number.isFinite(tokens.in)
        ? tokens.in
        : null;
  const tokensOut =
    tokens && Number.isFinite(tokens.tokensOut)
      ? tokens.tokensOut
      : tokens && Number.isFinite(tokens.out)
        ? tokens.out
        : null;

  const vals = {
    calls: Number.isFinite(calls) ? calls : null,
    sessions: Number.isFinite(sessions) ? sessions : null,
    attempts: Number.isFinite(attempts) ? attempts : null,
    tokensIn,
    tokensOut,
    durationMs: Number.isFinite(duration) ? duration : null,
  };

  const anyData = Object.values(vals).some((v) => v !== null);
  if (!anyData) {
    return {
      volume: null,
      calls: null,
      sessions: null,
      attempts: null,
      tokensIn: null,
      tokensOut: null,
      durationMs: null,
      cost: null,
      coverage: 0,
      status: RATING_STATUS.insufficient,
      policyVersion,
    };
  }

  // Нормировка каждой presenti метрики в скор 0-100 через clamp(value/cap,0,1).
  const norm = {};
  let weightedSum = 0;
  let weightSum = 0;
  let present = 0;

  const metrics = [
    { key: 'calls', cap: VOLUME_CAPS.calls, weight: 1 },
    { key: 'sessions', cap: VOLUME_CAPS.sessions, weight: 1 },
    { key: 'attempts', cap: VOLUME_CAPS.attempts, weight: 1 },
    { key: 'tokensIn', cap: VOLUME_CAPS.tokens, weight: 1 },
    { key: 'tokensOut', cap: VOLUME_CAPS.tokens, weight: 1 },
    { key: 'durationMs', cap: VOLUME_CAPS.durationMs, weight: 1 },
  ];

  for (const m of metrics) {
    const v = vals[m.key];
    if (v === null) continue;
    present++;
    const score = 100 * Math.max(0, Math.min(1, v / m.cap));
    norm[m.key] = Math.round(score * 100) / 100;
    weightedSum += m.weight * score;
    weightSum += m.weight;
  }

  const volume = weightSum > 0 ? weightedSum / weightSum : null;
  const coverage = present / metrics.length;

  let status;
  if (volume === null) {
    status = RATING_STATUS.insufficient;
  } else if (coverage < 1) {
    status = RATING_STATUS.provisional;
  } else {
    status = RATING_STATUS.measured;
  }

  const cost = tokensIn != null || tokensOut != null ? (tokensIn || 0) + (tokensOut || 0) : null;

  return {
    volume: volume !== null ? Math.round(volume * 100) / 100 : null,
    calls: vals.calls,
    sessions: vals.sessions,
    attempts: vals.attempts,
    tokensIn: vals.tokensIn,
    tokensOut: vals.tokensOut,
    durationMs: vals.durationMs,
    cost,
    coverage: Math.round(coverage * 100) / 100,
    status,
    policyVersion,
  };
}

// ---------------------------------------------------------------- versioned summary Q/R/S

/**
 * Сводный рейтинг Q/R/S с версией policy (doc:118, задача #675).
 * Собирает компоненты Q (computeCombinedQ из quality.mjs), R, S, Volume.
 * policyVersion — строка (например 'ocw-rating/v1'), включается в вывод;
 * все функции принимают policyVersion и подтверждают воспроизводимость вывода по этой версии.
 *
 * Неизвестное ≠ нулю/100: отсутствующий компонент → null, не 0/100.
 * Модель с недостаточными/устаревшими данными не получает фиктивную сводку
 * (статус insufficient/stale, компоненты null).
 * Вывод воспроизводим по policyVersion: одинаковые входы + policyVersion → одинаковый результат.
 *
 * @param {Object} input
 *   { q, r, s, volume, policyVersion, model, endpoint, profile, role, freshness, now }
 *   q — результат computeCombinedQ; r — результат computeR; s — результат computeS;
 *   volume — результат computeVolume; freshness — результат computeFreshness.
 * @returns {Object} { policyVersion, model, endpoint, profile, role, q, r, s, volume,
 *   confidence, coverage, status, freshness, reproducible }
 */
export function computeRatingSummary({
  q,
  r,
  s,
  volume,
  policyVersion = DEFAULT_POLICY_VERSION,
  model = null,
  endpoint = null,
  profile = null,
  role = null,
  freshness = null,
  now,
} = {}) {
  const components = [q, r, s, volume];
  const names = ['q', 'r', 's', 'volume'];
  let present = 0;

  const compOut = {};
  for (let i = 0; i < names.length; i++) {
    const c = components[i];
    const hasValue = c && (c.q !== null || c.rapi !== null || c.s !== null || c.volume !== null);
    compOut[names[i]] = hasValue ? c : null;
    if (hasValue) present++;
  }

  const coverage = present / components.length;

  // Confidence: high при measured+fresh+достаточном n, иначе ниже.
  const allMeasured = components.every((c) => c && c.status === RATING_STATUS.measured);
  const fresh = freshness ? freshness.fresh : false;
  const sufficientN = r ? r.n >= MIN_CALLS_FOR_MEASURED : false;
  let confidence;
  if (allMeasured && fresh && sufficientN) {
    confidence = 'high';
  } else if (present >= 2 && fresh) {
    confidence = 'medium';
  } else {
    confidence = 'low';
  }

  // Status: measured|provisional|insufficient|stale.
  // stale — если любой компонент stale или freshness stale.
  let measuredAt = null;
  let validUntil = null;
  if (r) {
    measuredAt = r.measuredAt ?? null;
    validUntil = r.validUntil ?? null;
  }
  let isStale = false;
  if (validUntil != null && now != null) {
    isStale = now >= validUntil;
  }
  if (freshness && freshness.stale) isStale = true;
  if (components.some((c) => c && c.status === RATING_STATUS.stale)) isStale = true;

  let status;
  if (isStale) {
    status = RATING_STATUS.stale;
  } else if (present === 0) {
    status = RATING_STATUS.insufficient;
  } else if (coverage < 1 || !allMeasured || !fresh) {
    status = RATING_STATUS.provisional;
  } else {
    status = RATING_STATUS.measured;
  }

  // Компоненты null, если их нет (неизвестное ≠ 0/100).
  const qOut = compOut.q
    ? { q: compOut.q.q, qLower: compOut.q.qLower, status: compOut.q.status, coverage: compOut.q.coverage }
    : null;
  const rOut = compOut.r
    ? {
        rapi: compOut.r.rapi,
        rlower: compOut.r.rlower,
        n: compOut.r.n,
        status: compOut.r.status,
        coverage: compOut.r.coverage,
      }
    : null;
  const sOut = compOut.s
    ? {
        s: compOut.s.s,
        l: compOut.s.l,
        t: compOut.s.t,
        d: compOut.s.d,
        status: compOut.s.status,
        coverage: compOut.s.coverage,
      }
    : null;
  const vOut = compOut.volume
    ? {
        volume: compOut.volume.volume,
        calls: compOut.volume.calls,
        sessions: compOut.volume.sessions,
        attempts: compOut.volume.attempts,
        tokensIn: compOut.volume.tokensIn,
        tokensOut: compOut.volume.tokensOut,
        durationMs: compOut.volume.durationMs,
        cost: compOut.volume.cost,
        status: compOut.volume.status,
        coverage: compOut.volume.coverage,
      }
    : null;

  return {
    policyVersion,
    model,
    endpoint,
    profile,
    role,
    q: qOut,
    r: rOut,
    s: sOut,
    volume: vOut,
    confidence,
    coverage: Math.round(coverage * 100) / 100,
    status,
    freshness: freshness ?? null,
    measuredAt,
    validUntil,
    reproducible: true,
  };
}
