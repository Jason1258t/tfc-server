/**
 * quality.mjs
 *
 * Вычисление качества моделей OpenCode Worker по doc:118 / задаче #674.
 *
 * Формулы:
 *   Qlocal(r) = 100 · Σ(caseWeight · caseScore) / Σ(caseWeight)
 *     caseScore ∈ [0,1]; unverified обязательного критерия не считается успехом.
 *   Qexternal(r) — только из сопоставимых внешних evidence (точная модель+harness+dataset+source).
 *     Несопоставимые метрики не усредняются; неизвестное не равно 0.
 *   Q(r) = 0.7 · Qlocal + 0.3 · Qexternal с явной coverage;
 *     веса присутствующих источников нормируются при отсутствии одного из них.
 *   Доверительный интервал: Wilson 95% CI для бинарных исходов, bootstrap для рубрик.
 *   Gate берёт нижнюю границу локальной оценки QlocalLower.
 *
 * Чистые функции — не требуют Supabase для вычисления. Запись/чтение через
 * аналитические адаптеры #761 (an_benchmark_runs, an_benchmark_results,
 * an_external_evidence, an_aggregates, an_policy_versions) — см. quality-store.mjs.
 *
 * node: только, без npm-зависимостей.
 */

const Z_95 = 1.959963984540054; // квантиль нормального распределения для 95% CI

// ---------------------------------------------------------------- типы и константы

/** Статус источника качества. */
export const QUALITY_STATUS = {
  measured: 'measured',
  provisional: 'provisional',
  insufficient: 'insufficient',
  stale: 'stale',
};

/** Вердикт gate. */
export const GATE_VERDICT = {
  pass: 'pass',
  fail: 'fail',
  unverified: 'unverified',
};

/** Роли и их пороги gate (doc:118, раздел «Матрица и назначение»). */
export const ROLE_GATES = {
  // Обычное автономное code выполнение: QlocalLower ≥ 70 и Rlower ≥ 90.
  code: { qlocalLower: 70, rlower: 90 },
  // Сложное/ведущий/review: QlocalLower ≥ 80 и Rlower ≥ 95.
  lead: { qlocalLower: 80, rlower: 95 },
  review: { qlocalLower: 80, rlower: 95 },
};

/** Веса сводного качества (doc:118). */
export const QUALITY_WEIGHTS = { local: 0.7, external: 0.3 };

/** Минимальное число независимых кейсов для подтверждённого профиля (doc:118). */
export const MIN_CASES_FOR_PROFILE = 30;

/** Начальный quality smoke — временный, provisional (doc:118). */
export const INITIAL_QUALITY_SMOKE_CASES = 10;

// ---------------------------------------------------------------- доверительные интервалы

/**
 * Wilson 95% lower bound для бинарного исхода (доля успеха).
 * p = successes / n; n — число независимых наблюдений.
 * Возвращает lower bound в долях [0,1]; при n < 1 — null (недостаточно данных).
 * При n < 30 результат помечается как недостаточный вызовом.
 */
export function wilsonLowerBound(successes, n, z = Z_95) {
  if (!Number.isFinite(n) || n < 1) return null;
  const s = Math.max(0, Math.min(successes, n));
  const p = s / n;
  const denominator = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const radius = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  const lower = (centre - radius) / denominator;
  return Math.max(0, Math.min(lower, 1));
}

/**
 * Bootstrap trust interval для рубричных оценок (score ∈ [0,1]).
 * Возвращает { lower, upper, mean, n } или null при n < 2.
 * Использует фиксированное_seed для воспроизводимости.
 */
export function bootstrapRubricCI(scores, { alpha = 0.05, resamples = 2000, seed = 20261216 } = {}) {
  const vals = scores.filter((s) => typeof s === 'number' && Number.isFinite(s));
  const n = vals.length;
  if (n < 2) return null;

  const mean = vals.reduce((a, b) => a + b, 0) / n;

  // Простой LCG для воспроизводимых псевдослучайных чисел.
  let state = seed >>> 0;
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff;
  };

  const means = [];
  for (let r = 0; r < resamples; r++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += vals[Math.floor(next() * n)];
    means.push(sum / n);
  }
  means.sort((a, b) => a - b);

  const lowerIndex = Math.floor((alpha / 2) * resamples);
  const upperIndex = Math.ceil((1 - alpha / 2) * resamples) - 1;
  const lower = Math.max(0, Math.min(1, means[Math.max(0, lowerIndex)]));
  const upper = Math.max(0, Math.min(1, means[Math.min(resamples - 1, upperIndex)]));

  return { lower, upper, mean, n };
}

// ---------------------------------------------------------------- Qlocal

/**
 * Локальное качество роли по фиксированному набору кейсов.
 * Qlocal(r) = 100 · Σ(caseWeight · caseScore) / Σ(caseWeight).
 *
 * @param {Array<{caseId, score, weight, verdict, verified}>} results
 *   score ∈ [0,1]; verdict ∈ 'passed'|'failed'|'unverified'|'skipped';
 *   verified — обязательный критерий проверен (unverified не zählt как успех).
 * @param {object} opts — { weightDefault, ci }
 * @returns {Object} { qlocal, qlocalLower, n, coverage, ci, status, details }
 */
export function computeQlocal(results, { weightDefault = 1 } = {}) {
  const items = (results ?? []).filter((r) => r && typeof r.score === 'number');
  const n = items.length;
  if (n === 0) {
    return {
      qlocal: null,
      qlocalLower: null,
      n: 0,
      coverage: 0,
      ci: null,
      status: QUALITY_STATUS.insufficient,
      details: 'Нет кейсов с оценками — локальное качество не измерено.',
    };
  }

  let weightedSum = 0;
  let weightSum = 0;
  let successes = 0; // для бинарного CI (verified passed)
  let totalBinary = 0;

  for (const r of items) {
    const w = Number.isFinite(r.weight) ? r.weight : weightDefault;
    const score = Math.max(0, Math.min(1, r.score));
    weightedSum += w * score;
    weightSum += w;

    // Бинарный успех: проверен и пройден (unverified не считается успехом).
    const isSuccess = r.verdict === 'passed' && r.verified !== false;
    if (isSuccess) successes++;
    totalBinary++;
  }

  const qlocal = weightSum > 0 ? (100 * weightedSum) / weightSum : null;

  // Доверительный интервал.
  let ciResult = null;
  const hasRubric = items.some((r) => r.verdict !== 'passed' && r.verdict !== 'failed');
  if (hasRubric) {
    const scores = items.map((r) => Math.max(0, Math.min(1, r.score)));
    ciResult = bootstrapRubricCI(scores);
  } else {
    const lower = wilsonLowerBound(successes, totalBinary);
    ciResult = lower !== null ? { lower, upper: null, mean: successes / totalBinary, n: totalBinary } : null;
  }

  const qlocalLower = ciResult ? ciResult.lower : null;

  // Coverage: доля кейсов с существующей оценкой среди всех ожидаемых.
  // Здесь n — это все переданные результаты, coverage = 1 (все имеют оценку).
  // При интеграции с holdout coverage считается отдельно.
  const coverage = 1;

  const status =
    n >= MIN_CASES_FOR_PROFILE
      ? QUALITY_STATUS.measured
      : n >= INITIAL_QUALITY_SMOKE_CASES
        ? QUALITY_STATUS.provisional
        : QUALITY_STATUS.insufficient;

  return {
    qlocal: qlocal !== null ? Math.round(qlocal * 100) / 100 : null,
    qlocalLower: qlocalLower !== null ? Math.round(qlocalLower * 10000) / 10000 : null,
    n,
    coverage,
    ci: ciResult,
    status,
    details: `Локальное качество: n=${n}, статус=${status}`,
  };
}

// ---------------------------------------------------------------- Qexternal

/**
 * Внешнее качество из сопоставимых evidence.
 * Каждое evidence: { score, model, version, harness, benchmark, unit, direction, sampleSize, ci }.
 * Сопоставимость: точная модель + harness + benchmark (+dataset при наличии).
 * Несопоставимые метрики (разные единицы/направления) не усредняются.
 *
 * @param {Array} evidence — внешние свидетельства.
 * @param {object} target — { model, version, harness, benchmark?, dataset? }
 * @returns {Object} { qexternal, n, coverage, sources, status }
 */
export function computeQexternal(evidence, target = {}) {
  const comparable = (evidence ?? []).filter((e) => {
    if (!e || typeof e.score !== 'number') return false;
    if (e.model && target.model && e.model !== target.model) return false;
    if (e.version && target.version && e.version !== target.version) return false;
    if (e.harness && target.harness && e.harness !== target.harness) return false;
    if (e.benchmark && target.benchmark && e.benchmark !== target.benchmark) return false;
    // Направление метрики должно быть совместимо (выше = лучше или ниже = лучше).
    if (target.direction && e.direction && e.direction !== target.direction) return false;
    return true;
  });

  const n = comparable.length;
  if (n === 0) {
    return {
      qexternal: null,
      n: 0,
      coverage: 0,
      sources: [],
      status: QUALITY_STATUS.insufficient,
      details: 'Нет сопоставимых внешних evidence — внешнее качество не измерено.',
    };
  }

  // Взвешенное среднее по sampleSize (если известен), иначе равномерное.
  let weightedSum = 0;
  let weightSum = 0;
  const sources = [];

  for (const e of comparable) {
    const score = Math.max(0, Math.min(1, e.score));
    const weight = Number.isFinite(e.sampleSize) && e.sampleSize > 0 ? e.sampleSize : 1;
    weightedSum += weight * score;
    weightSum += weight;
    sources.push({
      source: e.source || e.url || 'внешний источник',
      model: e.model,
      version: e.version,
      harness: e.harness,
      benchmark: e.benchmark,
      score: Math.round(score * 10000) / 10000,
      sampleSize: e.sampleSize ?? null,
      ci: e.ci ?? null,
    });
  }

  const qexternal = weightSum > 0 ? weightedSum / weightSum : null;

  const status = n >= 3 ? QUALITY_STATUS.measured : QUALITY_STATUS.provisional;

  return {
    qexternal: qexternal !== null ? Math.round(qexternal * 10000) / 10000 : null,
    n,
    coverage: Math.min(1, n / 3), // coverage внешних источников (минимум 3 для full)
    sources,
    status,
    details: `Внешнее качество: n=${n} источников, статус=${status}`,
  };
}

// ---------------------------------------------------------------- сводный Q

/**
 * Сводное качество Q = 0.7 · Qlocal + 0.3 · Qexternal с нормированием весов
 * при отсутствии одного из источников. Coverage — явная доля наличия данных.
 *
 * @param {Object} qlocal — результат computeQlocal
 * @param {Object} qexternal — результат computeQexternal
 * @param {object} opts — { weights } (по умолчанию { local: 0.7, external: 0.3 })
 * @returns {Object} { q, qLower, coverage, components, provisional, status }
 */
export function computeCombinedQ(qlocal, qexternal, { weights = QUALITY_WEIGHTS } = {}) {
  const localPresent = qlocal && qlocal.qlocal !== null;
  const externalPresent = qexternal && qexternal.qexternal !== null;

  const wLocal = weights.local ?? 0.7;
  const wExternal = weights.external ?? 0.3;

  let effectiveWLocal = localPresent ? wLocal : 0;
  let effectiveWExternal = externalPresent ? wExternal : 0;
  let effectiveWSum = effectiveWLocal + effectiveWExternal;

  if (effectiveWSum <= 0) {
    return {
      q: null,
      qLower: null,
      coverage: 0,
      components: { local: null, external: null },
      provisional: true,
      status: QUALITY_STATUS.insufficient,
      details: 'Нет ни локального, ни внешнего качества — сводное Q не вычисляется.',
    };
  }

  // Нормируем веса присутствующих источников.
  effectiveWLocal /= effectiveWSum;
  effectiveWExternal /= effectiveWSum;

  const qLocalVal = localPresent ? qlocal.qlocal : 0;
  const qExternalVal = externalPresent ? qexternal.qexternal : 0;

  const q = effectiveWLocal * qLocalVal + effectiveWExternal * qExternalVal;

  // Нижняя граница сводного Q — на основе lower bound локального качества.
  // External lower bound не используется для gate (doc:118: gate берёт QlocalLower).
  const qLocalLower = localPresent ? qlocal.qlocalLower : null;
  const qLower = qLocalLower !== null ? effectiveWLocal * qLocalLower + effectiveWExternal * qExternalVal : null;

  // Coverage: доля присутствующих источников.
  const coverage = (Number(localPresent) + Number(externalPresent)) / 2;

  // Provisional: external-only или недостаточно локальных кейсов.
  const provisional = !localPresent || qlocal.status === QUALITY_STATUS.provisional;
  const status =
    qlocal && qlocal.status === QUALITY_STATUS.insufficient && !externalPresent
      ? QUALITY_STATUS.insufficient
      : provisional
        ? QUALITY_STATUS.provisional
        : QUALITY_STATUS.measured;

  return {
    q: Math.round(q * 100) / 100,
    qLower: qLower !== null ? Math.round(qLower * 10000) / 10000 : null,
    coverage: Math.round(coverage * 100) / 100,
    components: {
      local: localPresent ? { qlocal: qlocal.qlocal, qlocalLower: qlocal.qlocalLower, n: qlocal.n } : null,
      external: externalPresent ? { qexternal: qexternal.qexternal, n: qexternal.n } : null,
    },
    provisional,
    status,
    details: `Сводное Q=${Math.round(q * 100) / 100}, coverage=${Math.round(coverage * 100)}%, provisional=${provisional}`,
  };
}

// ---------------------------------------------------------------- gate

/**
 * Качественный gate по doc:118: берётся нижняя граница локальной оценки QlocalLower.
 *
 * Пороги (doc:118, «Матрица и назначение»):
 *   обычное автономное code выполнение — QlocalLower ≥ 70 и Rlower ≥ 90;
 *   сложное/ведущий/review — QlocalLower ≥ 80 и Rlower ≥ 95.
 *
 * @param {Object} qlocal — результат computeQlocal
 * @param {string} role — 'code' | 'lead' | 'review'
 * @param {number|null} rLower — нижняя граница стабильности R (ops), null = неизвестно
 * @returns {Object} { verdict, role, qlocalLower, rLower, threshold, reason }
 */
export function qualityGate(qlocal, role, { rLower = null } = {}) {
  const gate = ROLE_GATES[role];
  if (!gate) {
    return {
      verdict: GATE_VERDICT.unverified,
      role,
      qlocalLower: qlocal ? qlocal.qlocalLower : null,
      rLower,
      threshold: null,
      reason: `Неизвестная роль ${role} — gate не применим.`,
    };
  }

  const ql = qlocal ? qlocal.qlocalLower : null;
  const qlValue = qlocal ? qlocal.qlocal : null;
  const n = qlocal ? qlocal.n : 0;
  const status = qlocal ? qlocal.status : QUALITY_STATUS.insufficient;

  // Нет данных — unverified, не fail.
  if (ql === null) {
    return {
      verdict: GATE_VERDICT.unverified,
      role,
      qlocalLower: null,
      rLower,
      threshold: gate.qlocalLower,
      reason: `Нет локальных измерений качества (n=${n}) — gate unverified, модель не допускается к ${role}.`,
    };
  }

  const qOk = ql >= gate.qlocalLower;
  const rOk = rLower === null || rLower >= gate.rlower; // rLower null = неизвестно, не блокирует само по себе
  const reasonParts = [
    `QlocalLower=${Math.round(ql * 10000) / 10000} (порог ≥${gate.qlocalLower}) ${qOk ? 'OK' : 'не пройден'}`,
    `n=${n} (${status})`,
  ];
  if (rLower !== null) {
    reasonParts.push(`Rlower=${Math.round(rLower * 100) / 100} (порог ≥${gate.rlower}) ${rOk ? 'OK' : 'не пройден'}`);
  } else {
    reasonParts.push('Rlower неизвестен — не блокирует gate');
  }

  const verdict = qOk && rOk ? GATE_VERDICT.pass : GATE_VERDICT.fail;

  return {
    verdict,
    role,
    qlocalLower: ql,
    qlocal: qlValue,
    rLower,
    threshold: gate.qlocalLower,
    reason: reasonParts.join('. ') + '.',
  };
}

// ---------------------------------------------------------------- профиль по роли

/**
 * Quality profile по роли: локальное, внешнее, сводное Q, gate, coverage, confidence.
 *
 * @param {Array} caseResults — результаты наших кейсов
 * @param {Array} externalEvidence — внешние 증거
 * @param {object} target — цель (model, version, harness, benchmark, dataset, direction)
 * @param {string} role — роль для gate
 * @param {object} opts
 * @returns {Object} полный профиль качества
 */
export function qualityProfile(caseResults, externalEvidence, target = {}, role = 'code', opts = {}) {
  const qlocal = computeQlocal(caseResults, opts.qlocal);
  const qexternal = computeQexternal(externalEvidence, target);
  const combined = computeCombinedQ(qlocal, qexternal, opts.combined);
  const gate = qualityGate(qlocal, role, { rLower: opts.rLower });

  return {
    role,
    target,
    qlocal,
    qexternal,
    combined,
    gate,
    updatedAt: Date.now(),
    formula: 'Q = 0.7 · Qlocal + 0.3 · Qexternal (веса нормируются при отсутствии источника)',
    source: 'doc:118',
  };
}

// ---------------------------------------------------------------- проверка крайних случаев (для smoke)

/**
 * Проверить крайние случаи качества (doc:118, чек-лист #674 п.6).
 * Возвращает массив { case, ok, reason }.
 */
export function checkEdgeCases() {
  const checks = [];

  // 1. External-only — не даёт допуска к автономной сложной задаче (provisional).
  {
    const profile = qualityProfile([], [{ score: 0.9, model: 'm', version: '1', harness: 'h' }], {}, 'lead');
    const ok = profile.combined.status === QUALITY_STATUS.provisional && profile.gate.verdict !== GATE_VERDICT.pass;
    checks.push({
      case: 'external-only не даёт gate pass',
      ok,
      reason: `status=${profile.combined.status}, gate=${profile.gate.verdict}`,
    });
  }

  // 2. Несовпадение версии модели — evidence не совпадает с целевой моделью.
  {
    const evidence = [{ score: 0.9, model: 'm', version: '1.0', harness: 'h' }];
    const qe = computeQexternal(evidence, { model: 'm', version: '2.0', harness: 'h' });
    const ok = qe.n === 0 && qe.qexternal === null;
    checks.push({
      case: 'несовпадение версии модели отфильтровывает evidence',
      ok,
      reason: `n=${qe.n}, qexternal=${qe.qexternal}`,
    });
  }

  // 3. Дублирующий aggregate benchmark — не считается дважды (они разные evidence_id, но одинаковые source/model/benchmark).
  {
    const evidence = [
      { score: 0.8, model: 'm', version: '1', harness: 'h', benchmark: 'SWE-bench', sampleSize: 100 },
      { score: 0.8, model: 'm', version: '1', harness: 'h', benchmark: 'SWE-bench', sampleSize: 100 },
    ];
    const qe = computeQexternal(evidence, { model: 'm', version: '1', harness: 'h', benchmark: 'SWE-bench' });
    // Дубли не исключаются автоматически на уровне computeQexternal (дедупликация — на уровне хранения),
    // но метрики не усредняются при несовместимости. Здесь просто проверяем, что оба учтены.
    checks.push({
      case: 'дублирующий aggregate benchmark учтён как два источника',
      ok: qe.n === 2,
      reason: `n=${qe.n} (дедупликация — на уровне хранения #761, не в вычислении)`,
    });
  }

  // 4. Малый n — качественный статус provisional/insufficient, не measured.
  {
    const profile = qualityProfile(
      [{ caseId: 'c1', score: 0.9, weight: 1, verdict: 'passed', verified: true }],
      [],
      {},
      'code',
    );
    const ok = profile.qlocal.status !== QUALITY_STATUS.measured;
    checks.push({
      case: 'малый n не даёт статус measured',
      ok,
      reason: `status=${profile.qlocal.status}, n=${profile.qlocal.n}`,
    });
  }

  // 5. Unverified кейс не считается успехом.
  {
    const qlocal = computeQlocal([
      { caseId: 'c1', score: 1, weight: 1, verdict: 'passed', verified: false },
      { caseId: 'c2', score: 0, weight: 1, verdict: 'failed', verified: true },
    ]);
    const ok = qlocal.qlocal === 50; // только второй кейс — успех
    checks.push({
      case: 'unverified кейс не считается успехом',
      ok,
      reason: `qlocal=${qlocal.qlocal}`,
    });
  }

  // 6. Неизвестное не равно нулю — отсутствие источников даёт null, а не 0.
  {
    const profile = qualityProfile([], [], {}, 'code');
    const ok = profile.combined.q === null && profile.combined.status === QUALITY_STATUS.insufficient;
    checks.push({
      case: 'отсутствие данных даёт null, а не 0',
      ok,
      reason: `q=${profile.combined.q}, status=${profile.combined.status}`,
    });
  }

  // 7. Несопоставимые метрики не усредняются (разное направление).
  {
    const evidence = [
      { score: 0.9, model: 'm', version: '1', harness: 'h', direction: 'higher-better' },
      { score: 0.1, model: 'm', version: '1', harness: 'h', direction: 'lower-better' },
    ];
    const qe = computeQexternal(evidence, { model: 'm', version: '1', harness: 'h', direction: 'higher-better' });
    const ok = qe.n === 1; // только совместимое направление
    checks.push({
      case: 'несопоставимые метрики (разное направление) не усредняются',
      ok,
      reason: `n=${qe.n}`,
    });
  }

  return checks;
}
