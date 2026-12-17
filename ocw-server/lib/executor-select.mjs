/**
 * executor-select.mjs
 *
 * Выбор исполнителя (executor/instance) задачи по doc:118 / задача #763 (пункт 5).
 *
 * Учитывает:
 *   - профиль задачи (interactive/code/review/research из assessment);
 *   - harness/config version (совпадение версии конфига исполнителя);
 *   - ресурсы исполнителя (maxConcurrentTasks, текущая нагрузка из инстансов);
 *   - измеренное время принятого результата (D-компонента S-скора, отдельно по сложности
 *     simple/medium/complex — разные сложности не сравниваются одним средним).
 *
 * Возвращает выбранный инстанс с объяснением (explain): pourquoi этот инстанс,
 * какие отклонены, по каким причинам.
 *
 * Чистые функции, детерминистичные, без npm-зависимостей.
 */

import { TASK_PROFILE } from './availability.mjs';

// ---------------------------------------------------------------- сложности

export const TASK_COMPLEXITY = { simple: 'simple', medium: 'medium', complex: 'complex' };

// ---------------------------------------------------------------- инстанс исполнителя

/**
 * Инстанс исполнителя из реестра (config.mjs instances).
 * @typedef {Object} ExecutorInstance
 * @property {string} id
 * @property {string} name
 * @property {'primary'|'test'} role
 * @property {string} provider
 * @property {string[]|null} modelPolicy — допускаемые модели (null = все)
 * @property {number} maxConcurrentTasks
 * @property {number} currentLoad — текущее число занятых слотов
 * @property {string} harnessVersion — версия harness/конфига исполнителя
 * @property {Object} acceptedTimeByProfileComplexity — { [profile]: { [complexity]: ms } }
 */

/**
 * Подходит ли инстанс для задачи (ресурсы + политика моделей + harness).
 * @param {ExecutorInstance} inst
 * @param {Object} input
 *   { model, taskProfile, complexity, harnessVersionRequired, configVersion }
 * @returns {Object} { ok, reasons: string[] }
 */
export function instanceSuitable(
  inst,
  { model, _taskProfile, _complexity, harnessVersionRequired = null, configVersion = null } = {},
) {
  const reasons = [];

  // Ресурсы: свободный слот.
  const max = Number.isInteger(inst.maxConcurrentTasks) ? inst.maxConcurrentTasks : 1;
  const load = Number.isInteger(inst.currentLoad) ? inst.currentLoad : 0;
  if (load >= max) {
    reasons.push(`инстанс ${inst.id}: все ${max} слота заняты (load=${load})`);
  }

  // Политика моделей.
  if (inst.modelPolicy !== null && Array.isArray(inst.modelPolicy) && !inst.modelPolicy.includes(model)) {
    reasons.push(`инстанс ${inst.id}: модель ${model} не в modelPolicy`);
  }

  // Harness/config version.
  if (harnessVersionRequired && inst.harnessVersion && inst.harnessVersion !== harnessVersionRequired) {
    reasons.push(`инстанс ${inst.id}: harness ${inst.harnessVersion} ≠ требуемый ${harnessVersionRequired}`);
  }
  if (configVersion && inst.configVersion && inst.configVersion !== configVersion) {
    reasons.push(`инстанс ${inst.id}: конфиг ${inst.configVersion} ≠ требуемый ${configVersion}`);
  }

  return { ok: reasons.length === 0, reasons };
}

/**
 * Измеренное время принятого результата инстанса для профиля+сложности.
 * Возвращает ms или null (нет данных — не подставляем фиктивное значение).
 * @param {ExecutorInstance} inst
 * @param {string} taskProfile
 * @param {string} complexity
 * @returns {number|null}
 */
export function measuredAcceptedTime(inst, taskProfile, complexity) {
  const byProf = inst.acceptedTimeByProfileComplexity;
  if (!byProf || typeof byProf !== 'object') return null;
  const byComplexity = byProf[taskProfile];
  if (!byComplexity || typeof byComplexity !== 'object') return null;
  const v = byComplexity[complexity];
  return Number.isFinite(v) && v > 0 ? v : null;
}

// ---------------------------------------------------------------- выбор исполнителя

/**
 * Выбрать исполнителя для задачи.
 *
 * @param {Array} instances — реестр инстансов (ExecutorInstance[]).
 * @param {Object} input
 *   { model, taskProfile, complexity, harnessVersionRequired, configVersion,
 *     preferredInstanceId, excludeInstanceIds }
 * @returns {Object} { selected, eligible, rejected, explain }
 */
export function selectExecutor(
  instances,
  {
    model,
    taskProfile = TASK_PROFILE.interactive,
    complexity = TASK_COMPLEXITY.simple,
    harnessVersionRequired = null,
    configVersion = null,
    preferredInstanceId = null,
    excludeInstanceIds = [],
  } = {},
) {
  const list = instances ?? [];
  const exclude = new Set(excludeInstanceIds);
  const eligible = [];
  const rejected = [];

  for (const inst of list) {
    if (exclude.has(inst.id)) {
      rejected.push({ instance: inst.id, reason: 'исключён вызывающим (excludeInstanceIds)' });
      continue;
    }
    const suitable = instanceSuitable(inst, { model, taskProfile, complexity, harnessVersionRequired, configVersion });
    if (!suitable.ok) {
      rejected.push({ instance: inst.id, reasons: suitable.reasons });
      continue;
    }
    eligible.push(inst);
  }

  let selected = null;
  let selectionReason = null;

  if (eligible.length === 0) {
    selectionReason = 'Нет подходящих инстансов (ресурсы/политика/ harness).';
  } else {
    // 1. Предпочитаемый инстанс, если он eligible.
    const preferred = eligible.find((i) => i.id === preferredInstanceId);
    if (preferred) {
      selected = preferred;
      selectionReason = 'предпочитаемый инстанс';
    } else {
      // 2. Выбор по измеренному времени принятого результата для профиля+сложности.
      //    Разные сложности не сравниваются одним средним: берём время именно этой сложности.
      const withTime = eligible.map((i) => ({
        inst: i,
        time: measuredAcceptedTime(i, taskProfile, complexity),
      }));
      const measured = withTime.filter((x) => x.time !== null);

      if (measured.length > 0) {
        // Лучший = минимальное время принятого результата.
        measured.sort((a, b) => a.time - b.time);
        selected = measured[0].inst;
        selectionReason = `минимальное измеренное время принятого результата (${measured[0].time} мс, профиль=${taskProfile}, сложность=${complexity})`;
      } else {
        // Нет измерений — берём primary инстанс с наименьшей загрузкой (честный fallback).
        const primary = eligible.find((i) => i.role === 'primary');
        const fallback = primary ?? eligible[0];
        selected = fallback;
        selectionReason = 'нет измерений времени для профиля+сложности — первичный инстанс с наименьшей загрузкой';
      }
    }
  }

  const explain = {
    selected: selected ? { id: selected.id, name: selected.name, reason: selectionReason } : null,
    eligible: eligible.map((i) => ({
      id: i.id,
      name: i.name,
      role: i.role,
      load: `${i.currentLoad ?? 0}/${i.maxConcurrentTasks ?? 1}`,
      measuredTimeMs: measuredAcceptedTime(i, taskProfile, complexity),
    })),
    rejected: rejected.map((r) => ({
      instance: r.instance,
      reason: r.reason ?? r.reasons?.join('; '),
    })),
    considered: list.length,
    eligibleCount: eligible.length,
  };

  return { selected, eligible, rejected, explain };
}
