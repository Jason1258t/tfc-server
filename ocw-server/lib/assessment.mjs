/**
 * assessment.mjs
 *
 * Оценка задачи OpenCode Worker по doc:118 / задача #763 (пункт 3).
 *
 * Читает полную карточку задачи: title, body, checklist, revision, dependsOn, project,
 * executor, criteria, area, kind, priority. Ключ кэша оценки включает
 * project + taskId + revision + criteriaHash + policyVersion — чтобы повторная оценка
 * той же ревизии возвращалась из кэша, а изменение задачи/критериев давало новый ключ.
 *
 * Исправлено относительно черновика:
 *   - коллизия пустого ключа (когда taskId/revision/criteria отсутствуют) — ключ строится
 *     из всех частей с явными маркерами отсутствия, пустая строка не является валидным ключом;
 *   - оценка текста-ссылки (когда в criteria/text только URL или сноска) — не заменяется
 *     на фиктивную оценку; явно помечается как unverified с evidence-type = link-only.
 *
 * Чистые функции, детерминистичные, без npm-зависимостей.
 */

import crypto from 'node:crypto';

// ---------------------------------------------------------------- критерии оценки

export const ASSESSMENT_CRITERIA = {
  complexity: 'complexity', // простое/среднее/сложное
  contextSize: 'contextSize', // объём контекста (токены)
  toolUse: 'toolUse', // требуется ли tool use
  vision: 'vision', // требуется ли visión
  research: 'research', // требуется ли исследование/доказательства
  reliability: 'reliability', // требование к надёжности результата
  latency: 'latency', // требование к отклику
};

// ---------------------------------------------------------------- hash карточки

/**
 * Хэш критериев оценки (stable, детерминистичный).
 * @param {Object} criteria — { complexity, contextSize, toolUse, vision, research, reliability, latency, ... }
 * @returns {string} sha256 hex (первые 16 символов)
 */
export function criteriaHash(criteria = {}) {
  const stable = {
    complexity: criteria.complexity ?? null,
    contextSize: criteria.contextSize ?? null,
    toolUse: criteria.toolUse ?? null,
    vision: criteria.vision ?? null,
    research: criteria.research ?? null,
    reliability: criteria.reliability ?? null,
    latency: criteria.latency ?? null,
    extra: criteria.extra ?? null,
  };
  return crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex').slice(0, 16);
}

/**
 * Ключ кэша оценки задачи: project + taskId + revision + criteriaHash + policyVersion.
 * Все части обязательны с явными маркерами отсутствия — пустой ключ невозможен
 * (исключаем коллизии разных задач с отсутствующими полями).
 * @param {Object} input
 *   { project, taskId, revision, criteriaHash, policyVersion }
 * @returns {string} ключ кэша
 */
export function assessmentCacheKey({ project, taskId, revision, criteriaHash: ch, policyVersion } = {}) {
  const parts = {
    project: project == null || project === '' ? '<no-project>' : String(project),
    taskId: taskId == null || taskId === '' ? '<no-task>' : String(taskId),
    revision: revision == null || revision === '' ? '<no-rev>' : String(revision),
    criteriaHash: ch == null || ch === '' ? '<no-criteria>' : String(ch),
    policyVersion: policyVersion == null || policyVersion === '' ? '<no-policy>' : String(policyVersion),
  };
  const raw = JSON.stringify(parts);
  // Прямая строка для отладки + хэш для компактности ключа.
  return `assess:${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24)}`;
}

/**
 * Проверить, что ключ кэша не пустой и не коллизионный (все части присутствуют).
 * @param {string} key
 * @returns {boolean}
 */
export function isValidCacheKey(key) {
  return typeof key === 'string' && key.startsWith('assess:') && key.length > 'assess:'.length + 8;
}

// ---------------------------------------------------------------- оценка задачи

/**
 * Оценка задачи: читает полную карточку, возвращает оценку complexisty, 요구емый профиль,
 * необходимые возможности и флаги.
 * @param {Object} task — полная карточка задачи (TaskService v1 / dev tracker):
 *   { id, project, title, body, checklist, revision, dependsOn, area, kind, priority,
 *     executor, criteria, createdAt, updatedAt }
 * @param {Object} opts — { policyVersion, criteriaOverride }
 * @returns {Object} { taskId, project, revision, cacheKey, profile, complexity, requires,
 *     assessment, evidenceType, reasons }
 */
export function assessTask(task, { policyVersion = 'ocw-routing/v1', criteriaOverride = {} } = {}) {
  if (!task || typeof task !== 'object') {
    throw new Error('assessment: задача обязательна');
  }
  const taskId = task.id == null ? null : String(task.id);
  const project = task.project == null ? null : String(task.project);
  const revision = task.revision == null ? null : String(task.revision);

  const criteria = { ...(task.criteria || {}), ...criteriaOverride };
  const ch = criteriaHash(criteria);
  const cacheKey = assessmentCacheKey({ project, taskId, revision, criteriaHash: ch, policyVersion });

  // Оценка сложности из критериев + карточки.
  const complexity = assessComplexity(criteria, task);

  // Требуемый профиль роли по сложности/типу задачи.
  const profile = requiredProfile(complexity, criteria, task.kind);

  // Требуемые возможности.
  const requires = requiredCapabilities(criteria, task);

  // evidence type: если в карточке/критериях только ссылка — link-only (не фиктивная оценка).
  const evidenceType = evidenceTypeOf(task, criteria);

  const reasons = [];
  if (!taskId) reasons.push('Задача без id — оценка не кэшируется (taskId=null).');
  if (!revision) reasons.push('Задача без ревизии — ключ кэша содержит <no-rev>.');
  if (!project) reasons.push('Задача без проекта — ключ кэша содержит <no-project>.');
  if (evidenceType === 'link-only') {
    reasons.push('Карточка содержит только текст-ссылку — оценка unverified, не заменяется на фиктивную.');
  }

  return {
    taskId,
    project,
    revision,
    cacheKey,
    policyVersion,
    criteria,
    criteriaHash: ch,
    complexity,
    profile,
    requires,
    assessment: {
      complexity,
      profile,
      requires,
      evidenceType,
      ready: Boolean(taskId && revision && project),
    },
    evidenceType,
    reasons,
    assessedAt: Date.now(),
  };
}

/** Оценочная сложность задачи. */
function assessComplexity(criteria, task) {
  let score = 0;
  const c = criteria;
  if (c.complexity === 'complex') score += 3;
  else if (c.complexity === 'medium') score += 2;
  else if (c.complexity === 'simple') score += 1;

  if (c.vision === true) score += 1;
  if (c.research === true) score += 1;
  if (c.toolUse === true) score += 1;
  if (c.reliability === 'high') score += 1;
  if (c.latency === 'low') score += 1;

  // Контекст.
  const ctx = Number(c.contextSize);
  if (Number.isFinite(ctx)) {
    if (ctx > 100000) score += 2;
    else if (ctx > 20000) score += 1;
  }

  const kind = String(task.kind || '');
  if (kind === 'feature' || kind === 'infra') score += 1;
  if (kind === 'refactor' || kind === 'fix') score += 0;

  if (score >= 6) return 'complex';
  if (score >= 3) return 'medium';
  return 'simple';
}

/** Требуемый профиль роли по сложности. */
function requiredProfile(complexity, criteria, kind) {
  if (criteria.research === true) return 'research';
  if (complexity === 'complex') return 'review';
  if (complexity === 'medium') return 'code';
  if (kind === 'review') return 'review';
  return 'interactive';
}

/** Требуемые возможности задачи. */
function requiredCapabilities(criteria, _task) {
  const requires = [];
  if (criteria.vision === true) requires.push('vision');
  if (criteria.toolUse === true) requires.push('tools');
  if (Number(criteria.contextSize) > 20000) requires.push('large-context');
  if (criteria.research === true) requires.push('research');
  return requires;
}

/** Тип доказательств: link-only если тело задачи только ссылки, а критерии пустые. */
function evidenceTypeOf(task, criteria) {
  const body = String(task.body || '').trim();
  const urlLike = /https?:\/\/\S+/;
  const bodyOnlyLinks =
    body.length > 0 &&
    body
      .split(/\s+/)
      .filter((t) => t.length > 0)
      .every((t) => urlLike.test(t) || t.startsWith('#'));
  const criteriaEmpty =
    !criteria || Object.keys(criteria).length === 0 || Object.values(criteria).every((v) => v == null || v === '');
  if (bodyOnlyLinks && criteriaEmpty) return 'link-only';
  return 'full';
}
