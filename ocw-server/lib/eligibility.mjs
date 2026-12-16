/**
 * eligibility.mjs
 *
 * Профили пригодности модели к роли и quality/reliability gates по doc:118
 * (раздел «Матрица и назначение», задача #675 подзадача 3).
 *
 * Пороги gate (doc:118):
 *   обычное автономное code выполнение — QlocalLower ≥ 70 и Rlower ≥ 90;
 *   сложное/ведущий/review — QlocalLower ≥ 80 и Rlower ≥ 95.
 *
 * Чистые функции, детерминистичные, без npm-зависимостей.
 * Интеграция с quality.mjs (ROLE_GATES, GATE_VERDICT, computeCombinedQ)
 * и ratings.mjs (computeRatingSummary, DEFAULT_POLICY_VERSION).
 */

import { ROLE_GATES, GATE_VERDICT } from './quality.mjs';
import { DEFAULT_POLICY_VERSION } from './ratings.mjs';

// Версия policy по умолчанию (воспроизводимость вывода eligibility).
export const DEFAULT_ELIGIBILITY_POLICY_VERSION = DEFAULT_POLICY_VERSION;

// Веса U-скора по роли (doc:118).
export const U_WEIGHTS = {
  code: { q: 0.6, rlower: 0.25, s: 0.15 },
  interactive: { q: 0.5, rlower: 0.2, s: 0.3 },
  review: { q: 0.75, rlower: 0.2, s: 0.05 },
  // Lead использует те же веса, что и review (сложное/ведущее выполнение, doc:118).
  lead: { q: 0.75, rlower: 0.2, s: 0.05 },
};

// Роли, для которых есть gate.
export const ELIGIBILITY_ROLES = ['code', 'lead', 'review'];

// ---------------------------------------------------------------- gateForRole

/**
 * Вернуть пороги gate для роли (doc:118).
 * Пороги берутся из quality.mjs ROLE_GATES — единый источник истины.
 *
 * @param {string} role — 'code' | 'lead' | 'review'
 * @returns {Object|null} { qlocalLower, rlower } или null при неизвестной роли.
 */
export function gateForRole(role) {
  const gate = ROLE_GATES[role];
  if (!gate) return null;
  return { qlocalLower: gate.qlocalLower, rlower: gate.rlower };
}

// ---------------------------------------------------------------- eligibilityProfile

/**
 * Профиль пригодности модели к роли.
 *
 * Берет qlocalLower из q (computeCombinedQ → qlocal.qlocalLower) и rlower из r (computeR).
 * Если данных нет (qlocalLower=null или rlower=null) — вердикт unverified (не fail),
 * модель не допускается.
 *
 * @param {Object} input
 *   { q, r, s, volume, role, policyVersion }
 *   q — результат computeCombinedQ (имеет q.qlocalLower или components.local.qlocalLower)
 *   r — результат computeR (имеет rlower)
 *   s — результат computeS (имеет s)
 *   volume — результат computeVolume (имеет volume)
 *   role — 'code' | 'lead' | 'review'
 *   policyVersion — строка версии policy (по умолчанию DEFAULT_POLICY_VERSION)
 * @returns {Object} { eligible, verdict, role, qlocalLower, rLower,
 *   threshold: {qlocalLower, rlower}, reasons: string[], policyVersion }
 */
export function eligibilityProfile({ q, r, _s, _volume, role, policyVersion = DEFAULT_POLICY_VERSION } = {}) {
  const reasons = [];
  const gate = gateForRole(role);

  if (!gate) {
    return {
      eligible: false,
      verdict: GATE_VERDICT.unverified,
      role,
      qlocalLower: null,
      rLower: null,
      threshold: null,
      reasons: [`Неизвестная роль "${role}" — gate не определён (doc:118).`],
      policyVersion,
    };
  }

  // qlocalLower из q: bevorzug q.qlocalLower (сводное), иначе components.local.qlocalLower.
  let qlocalLower = null;
  if (q && typeof q === 'object') {
    if (q.qlocalLower !== null && q.qlocalLower !== undefined) {
      qlocalLower = q.qlocalLower;
    } else if (q.components && q.components.local && q.components.local.qlocalLower !== null) {
      qlocalLower = q.components.local.qlocalLower;
    }
  }

  // rlower из r.
  let rLower = null;
  if (r && typeof r === 'object' && r.rlower !== null && r.rlower !== undefined) {
    rLower = r.rlower;
  }

  const qOk = qlocalLower !== null && qlocalLower >= gate.qlocalLower;
  const rOk = rLower !== null && rLower >= gate.rlower;

  // Нет локальных измерений качества → unverified, не fail.
  if (qlocalLower === null) {
    reasons.push(`Нет локальных измерений качества (QlocalLower=null) — порог ≥${gate.qlocalLower}.`);
    reasons.push(`Rlower=${rLower === null ? 'null' : Math.round(rLower * 100) / 100} (порог ≥${gate.rlower}).`);
    return {
      eligible: false,
      verdict: GATE_VERDICT.unverified,
      role,
      qlocalLower: null,
      rLower,
      threshold: { qlocalLower: gate.qlocalLower, rlower: gate.rlower },
      reasons,
      policyVersion,
    };
  }

  // Нет Rlower → unverified, не fail (Rlower=null означает неизвестно).
  if (rLower === null) {
    reasons.push(
      `QlocalLower=${Math.round(qlocalLower * 10000) / 10000} (порог ≥${gate.qlocalLower}) ${qOk ? 'OK' : 'не пройден'}.`,
    );
    reasons.push(`Нет измерений надёжности (Rlower=null) — порог ≥${gate.rlower}.`);
    return {
      eligible: false,
      verdict: GATE_VERDICT.unverified,
      role,
      qlocalLower,
      rLower: null,
      threshold: { qlocalLower: gate.qlocalLower, rlower: gate.rlower },
      reasons,
      policyVersion,
    };
  }

  // Оба компонента есть — сравниваем с порогами.
  reasons.push(
    `QlocalLower=${Math.round(qlocalLower * 10000) / 10000} (порог ≥${gate.qlocalLower}) ${qOk ? 'OK' : 'не пройден'}.`,
  );
  reasons.push(`Rlower=${Math.round(rLower * 100) / 100} (порог ≥${gate.rlower}) ${rOk ? 'OK' : 'не пройден'}.`);

  const verdict = qOk && rOk ? GATE_VERDICT.pass : GATE_VERDICT.fail;
  const eligible = verdict === GATE_VERDICT.pass;

  return {
    eligible,
    verdict,
    role,
    qlocalLower,
    rLower,
    threshold: { qlocalLower: gate.qlocalLower, rlower: gate.rlower },
    reasons,
    policyVersion,
  };
}

// ---------------------------------------------------------------- recommendModels

/**
 * Подбор (рекомендация) моделей к роли.
 *
 * Для каждого кандидата считает eligibilityProfile; отбрасывает не прошедшие gate
 * (verdict !== pass). Среди прошедших gate вычисляет U-скор по doc:118:
 *   Ucode   = 0.60·Q + 0.25·Rlower + 0.15·S   (обычное выполнение)
 *   Uinteractive = 0.50·Q + 0.20·Rlower + 0.30·S
 *   Ureview = 0.75·Q + 0.20·Rlower + 0.05·S
 *
 * Q — сводное combined.q (или qlocal.qlocal если combined нет),
 * Rlower — из r, S — s.s.
 * Отсутствующий обязательный компонент (Q/S/Rlower null) — модель не попадает
 * в рекомендации.
 *
 * Сортировка по убыванию U.
 *
 * @param {Array<{model, q, r, s, volume, policyVersion}>} candidates
 * @param {string} role — 'code' | 'lead' | 'review' | 'interactive'
 * @param {string} policyVersion — версия policy
 * @returns {Object} { role, policyVersion, recommended: [{model, u, verdict, q, rlower, s, reason}],
 *   rejected: [{model, reason}], totalConsidered }
 */
export function recommendModels(candidates, role, policyVersion = DEFAULT_POLICY_VERSION) {
  const weights = U_WEIGHTS[role];
  if (!weights) {
    return {
      role,
      policyVersion,
      recommended: [],
      rejected: [],
      totalConsidered: candidates ? candidates.length : 0,
    };
  }

  const recommended = [];
  const rejected = [];
  const list = candidates ?? [];

  for (const cand of list) {
    const model = cand.model ?? null;
    const profile = eligibilityProfile({
      q: cand.q,
      r: cand.r,
      s: cand.s,
      volume: cand.volume,
      role,
      policyVersion: cand.policyVersion ?? policyVersion,
    });

    if (profile.verdict !== GATE_VERDICT.pass) {
      rejected.push({
        model,
        reason: `Не прошёл gate роли ${role}: ${profile.reasons.join(' ')}`,
      });
      continue;
    }

    // Q: сводное combined.q, иначе qlocal.qlocal.
    let q = null;
    if (cand.q && typeof cand.q === 'object') {
      if (cand.q.q !== null && cand.q.q !== undefined) {
        q = cand.q.q;
      } else if (cand.q.components && cand.q.components.local && cand.q.components.local.qlocal !== null) {
        q = cand.q.components.local.qlocal;
      }
    }

    // Rlower — из r (уже есть в profile.rLower, но берём из cand.r для единообразия).
    let rlower = null;
    if (cand.r && typeof cand.r === 'object' && cand.r.rlower !== null && cand.r.rlower !== undefined) {
      rlower = cand.r.rlower;
    }

    // S — s.s.
    let s = null;
    if (cand.s && typeof cand.s === 'object' && cand.s.s !== null && cand.s.s !== undefined) {
      s = cand.s.s;
    }

    // Отсутствующий обязательный компонент — не нормируем в 100, не рекомендуем.
    if (q === null || rlower === null || s === null) {
      rejected.push({
        model,
        reason: `Неполные данные для U-скора (Q=${q === null ? 'null' : q}, Rlower=${rlower === null ? 'null' : rlower}, S=${s === null ? 'null' : s}) — модель не рекомендуется.`,
      });
      continue;
    }

    const u = weights.q * q + weights.rlower * rlower + weights.s * s;
    recommended.push({
      model,
      u: Math.round(u * 10000) / 10000,
      verdict: profile.verdict,
      q: Math.round(q * 100) / 100,
      rlower: Math.round(rlower * 100) / 100,
      s: Math.round(s * 100) / 100,
      reason: `U=${Math.round(u * 100) / 100} (Q=${Math.round(q * 100) / 100}, Rlower=${Math.round(rlower * 100) / 100}, S=${Math.round(s * 100) / 100}; веса ${role}: q=${weights.q}, rlower=${weights.rlower}, s=${weights.s}).`,
    });
  }

  // Сортировка по убыванию U.
  recommended.sort((a, b) => b.u - a.u);

  return {
    role,
    policyVersion,
    recommended,
    rejected,
    totalConsidered: list.length,
  };
}
