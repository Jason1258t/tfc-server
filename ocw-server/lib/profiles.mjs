/**
 * profiles.mjs
 *
 * Профили ролей OpenCode Worker и utility-подбор по doc:118 / задача #763 (пункт 4).
 *
 * interactive / code / review / research: quality floor (QlocalLower) и reliability floor
 * (Rlower), затем utility U по doc:118. explain включает rejected candidates, evidence/coverage
 * и fallback reason.
 *
 * Расширяет eligibility.mjs (ROLE_GATES: code/lead/review, U-веса) профилями
 * interactive и research, а также формирует объяснение выбора с отклонёнными кандидатами.
 *
 * Чистые функции, детерминистичные, без npm-зависимостей.
 */

import { DEFAULT_ELIGIBILITY_POLICY_VERSION } from './eligibility.mjs';
import { GATE_VERDICT } from './quality.mjs';

// ---------------------------------------------------------------- все профили角色

export const ROLE_PROFILES = ['interactive', 'code', 'review', 'research', 'lead'];

// Quality floor (QlocalLower) и reliability floor (Rlower) по профилю (doc:118).
// research — как review: сложная задача с доказательствами, высокие пороги.
// lead — те же пороги, что и review (сложное/ведущее выполнение, doc:118).
export const PROFILE_FLOORS = {
  interactive: { qlocalLower: 60, rlower: 85 },
  code: { qlocalLower: 70, rlower: 90 },
  review: { qlocalLower: 80, rlower: 95 },
  research: { qlocalLower: 80, rlower: 95 },
  lead: { qlocalLower: 80, rlower: 95 },
};

// Веса U-скора по профилю (doc:118: code/interactive/review; research = review, lead = review).
export const PROFILE_U_WEIGHTS = {
  interactive: { q: 0.5, rlower: 0.2, s: 0.3 },
  code: { q: 0.6, rlower: 0.25, s: 0.15 },
  review: { q: 0.75, rlower: 0.2, s: 0.05 },
  research: { q: 0.75, rlower: 0.2, s: 0.05 },
  lead: { q: 0.75, rlower: 0.2, s: 0.05 },
};

// ---------------------------------------------------------------- профиль качества роли

/**
 * Качественный профиль модели для роли: quality floor + reliability floor + evidence/coverage.
 * @param {Object} input
 *   { model, q, r, s, volume, role, policyVersion, caseResults, externalEvidence, target }
 * @returns {Object} { role, policyVersion, profile, utility, explain }
 */
export function roleQualityProfile({
  model,
  q,
  r,
  s,
  volume,
  role = 'code',
  policyVersion = DEFAULT_ELIGIBILITY_POLICY_VERSION,
  caseResults = [],
  externalEvidence = [],
  _target = {},
} = {}) {
  if (!ROLE_PROFILES.includes(role)) {
    return {
      role,
      policyVersion,
      eligible: false,
      verdict: GATE_VERDICT.unverified,
      reason: `Неизвестный профиль "${role}" — gate не определён.`,
      explain: { rejected: [], coverage: 0, fallback: null },
    };
  }

  const floors = PROFILE_FLOORS[role];
  const qlocal = q && q.components && q.components.local ? q.components.local : null;
  const qlocalLower = qlocal ? qlocal.qlocalLower : null;
  const qlocalValue = qlocal ? qlocal.qlocal : null;
  const rLower = r && r.rlower !== null ? r.rlower : null;
  const sScore = s && s.s !== null ? s.s : null;

  // Quality floor: QlocalLower ≥ порог профиля.
  const qOk = qlocalLower !== null && qlocalLower >= floors.qlocalLower;
  // Reliability floor: Rlower ≥ порог профиля.
  const rOk = rLower !== null && rLower >= floors.rlower;

  let verdict;
  const reasons = [];
  if (qlocalLower === null) {
    verdict = GATE_VERDICT.unverified;
    reasons.push(`Нет локальных измерений качества (QlocalLower=null) — профиль ${role} не доступен.`);
  } else if (!qOk) {
    verdict = GATE_VERDICT.fail;
    reasons.push(`QlocalLower=${Math.round(qlocalLower * 10000) / 10000} < пола ${floors.qlocalLower}.`);
  } else if (rLower === null) {
    verdict = GATE_VERDICT.unverified;
    reasons.push(`Rlower=null — надёжность не измерена, профиль ${role} не доступен.`);
  } else if (!rOk) {
    verdict = GATE_VERDICT.fail;
    reasons.push(`Rlower=${Math.round(rLower * 100) / 100} < пола ${floors.rlower}.`);
  } else {
    verdict = GATE_VERDICT.pass;
    reasons.push(
      `QlocalLower=${Math.round(qlocalLower * 10000) / 10000} ≥ ${floors.qlocalLower}; Rlower=${Math.round(rLower * 100) / 100} ≥ ${floors.rlower}.`,
    );
  }

  const eligible = verdict === GATE_VERDICT.pass;

  // Utility U по профилю (doc:118) только если все компоненты есть.
  let u = null;
  if (eligible && qlocalValue !== null && rLower !== null && sScore !== null) {
    const w = PROFILE_U_WEIGHTS[role];
    u = Math.round((w.q * qlocalValue + w.rlower * rLower + w.s * sScore) * 10000) / 10000;
  }

  // Evidence / coverage для explain.
  const evidenceCoverage = evidenceCoverageOf({ q, r, s, volume, caseResults, externalEvidence, _target });

  const explain = {
    rejected: eligible ? [] : [{ model, reason: reasons.join(' ') }],
    coverage: evidenceCoverage.coverage,
    sources: evidenceCoverage.sources,
    fallback: eligible
      ? null
      : `Никакая модель не прошла профиль ${role}; используйте fallback-код или задачу 연구 снижением сложности.`,
  };

  return {
    role,
    policyVersion,
    eligible,
    verdict,
    qlocalLower,
    rLower,
    s: sScore,
    u,
    floors,
    reason: reasons.join(' '),
    explain,
  };
}

/** Покрытие доказательств для explain. */
function evidenceCoverageOf({ q, r, s, volume, caseResults, externalEvidence, _target }) {
  const sources = [];
  let n = 0;
  if (q && q.components && q.components.local) {
    n += q.components.local.n || 0;
    sources.push({ type: 'local-cases', n: q.components.local.n });
  }
  if (q && q.components && q.components.external) {
    n += q.components.external.n || 0;
    sources.push({ type: 'external-evidence', n: q.components.external.n });
  }
  if (externalEvidence && Array.isArray(externalEvidence)) {
    sources.push({ type: 'external-raw', n: externalEvidence.length });
  }
  if (caseResults && Array.isArray(caseResults)) sources.push({ type: 'case-results', n: caseResults.length });
  if (r && r.n) {
    n += r.n;
    sources.push({ type: 'reliability-calls', n: r.n });
  }
  if (s && s.coverage != null) sources.push({ type: 'speed', coverage: s.coverage });
  if (volume && volume.coverage != null) sources.push({ type: 'volume', coverage: volume.coverage });

  // coverage: доля присутствующих компонентов данных (0..1).
  const componentsPresent = [
    q && q.q !== null,
    r && r.rapi !== null,
    s && s.s !== null,
    volume && volume.volume !== null,
  ].filter(Boolean).length;
  const coverage = Math.round((componentsPresent / 4) * 100) / 100;

  return { coverage, sources, n };
}

// ---------------------------------------------------------------- подбор моделей по профилю с explain

/**
 * Подбор (рекомендация) моделей для профиля роли с полным объяснением.
 * Для каждого кандидата считает roleQualityProfile; отбрасывает не прошедшие floor.
 * Среди прошедших — U-скор, сортировка по убыванию U.
 * explain включает rejected candidates, evidence/coverage и fallback reason.
 *
 * @param {Array} candidates — [{model, q, r, s, volume, policyVersion, caseResults, externalEvidence, target}]
 * @param {string} role — 'interactive' | 'code' | 'review' | 'research'
 * @param {string} policyVersion
 * @returns {Object} { role, policyVersion, recommended, rejected, totalConsidered, explain }
 */
export function recommendByProfile(candidates, role = 'code', policyVersion = DEFAULT_ELIGIBILITY_POLICY_VERSION) {
  if (!ROLE_PROFILES.includes(role)) {
    return {
      role,
      policyVersion,
      recommended: [],
      rejected: [],
      totalConsidered: candidates ? candidates.length : 0,
      explain: { rejected: [], coverage: 0, fallback: `Профиль "${role}" не определён.` },
    };
  }

  const recommended = [];
  const rejected = [];
  const list = candidates ?? [];
  const allReasons = [];

  for (const cand of list) {
    const model = cand.model ?? null;
    const profile = roleQualityProfile({
      model,
      q: cand.q,
      r: cand.r,
      s: cand.s,
      volume: cand.volume,
      role,
      policyVersion: cand.policyVersion ?? policyVersion,
      caseResults: cand.caseResults,
      externalEvidence: cand.externalEvidence,
      target: cand.target,
    });

    if (profile.verdict !== GATE_VERDICT.pass) {
      rejected.push({
        model,
        verdict: profile.verdict,
        reason: profile.reason || `Не прошёл профиль ${role}`,
        qlocalLower: profile.qlocalLower,
        rLower: profile.rLower,
        u: profile.u,
      });
      allReasons.push(`${model}: ${profile.reason}`);
      continue;
    }

    recommended.push({
      model,
      u: profile.u,
      verdict: profile.verdict,
      qlocalLower: profile.qlocalLower,
      rLower: profile.rLower,
      s: profile.s,
      q: cand.q && cand.q.q !== null ? cand.q.q : null,
      reason: `U=${profile.u} (Q=${cand.q && cand.q.q !== null ? Math.round(cand.q.q * 100) / 100 : 'null'}, Rlower=${profile.rLower}, S=${profile.s}; веса ${role})`,
    });
  }

  recommended.sort((a, b) => (b.u ?? 0) - (a.u ?? 0));

  // Coverage агрегирован по всем кандидатам.
  let totalN = 0;
  const allSources = [];
  for (const cand of list) {
    const ec = evidenceCoverageOf({
      q: cand.q,
      r: cand.r,
      s: cand.s,
      volume: cand.volume,
      caseResults: cand.caseResults,
      externalEvidence: cand.externalEvidence,
      target: cand.target,
    });
    totalN += ec.n;
    allSources.push(...ec.sources);
  }
  const componentsPresent = list.filter(
    (c) =>
      (c.q && c.q.q !== null) ||
      (c.r && c.r.rapi !== null) ||
      (c.s && c.s.s !== null) ||
      (c.volume && c.volume.volume !== null),
  ).length;
  const coverage = list.length ? Math.round((componentsPresent / (list.length * 4)) * 100) / 100 : 0;

  const explain = {
    rejected: rejected.map((r) => ({ model: r.model, verdict: r.verdict, reason: r.reason })),
    coverage,
    sources: allSources,
    totalN,
    fallback:
      recommended.length === 0
        ? `Все ${list.length} кандидатов отклонены профилем ${role}: ${allReasons.join('; ') || 'нет данных.'}`
        : null,
  };

  return {
    role,
    policyVersion,
    recommended,
    rejected,
    totalConsidered: list.length,
    explain,
  };
}
