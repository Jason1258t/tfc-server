/**
 * evidence.mjs
 *
 * Управление внешними evidence (открытыми данными о качестве моделей) по doc:118 / #674 п.1.
 *
 * Хранимые поля (таблица an_external_evidence, миграция 004, адаптер #761):
 *   evidence_id, url, publisher, published_at, retrieved_at, benchmark, version,
 *   model, score, sample_size, confidence_interval, project.
 *
 * Правила импорта:
 *   - evidence_id уникален (источник + модель + версия + бенчмарк).
 *   - source/version/exact model+harness/budget/score/CI фиксируются явно.
 *   - Несопоставимые метрики не усредняются (разные единицы/направления).
 *   - Неизвестное не равно нулю — отсутствующие поля остаются null.
 *   - External-only — provisional, не даёт допуска без локального качества.
 *
 * node: только, без npm-зависимостей.
 */

import crypto from 'node:crypto';

/** Обязательные поля при импорте evidence. */
const REQUIRED_FIELDS = ['evidence_id', 'url', 'model', 'score'];

/** Допустимые единицы/направления метрик. */
const VALID_DIRECTIONS = new Set(['higher-better', 'lower-better']);

/** Статус источника. */
export const EVIDENCE_STATUS = {
  new: 'new',
  duplicate: 'duplicate',
  invalid: 'invalid',
  imported: 'imported',
};

/**
 * Сгенерировать стабильный evidence_id из исходных данных.
 * Используется, если клиент не указал свой evidence_id.
 */
export function makeEvidenceId({ source, model, version, benchmark, url }) {
  const stable = JSON.stringify(
    { source: source ?? '', model: model ?? '', version: version ?? '', benchmark: benchmark ?? '', url: url ?? '' },
    (key, value) => (value === undefined ? null : value),
  );
  return `ev-${crypto.createHash('sha256').update(stable).digest('hex').slice(0, 16)}`;
}

/**
 * Валидировать одно внешнее evidence перед импортом.
 * Возвращает { ok, evidence, errors } — нормализованный объект или список ошибок.
 * Несопоставимые метрики не блокируют импорт, но отмечаются в поле compatibility.
 *
 * @param {object} raw — сырые поля evidence.
 * @param {object} opts — { defaultProject }
 * @returns {Object}
 */
export function validateEvidence(raw, { defaultProject = 'ocw' } = {}) {
  const errors = [];
  const warnings = [];

  const evidence = {
    evidence_id: String(raw.evidence_id ?? '').trim() || null,
    url: String(raw.url ?? '').trim() || null,
    publisher: String(raw.publisher ?? '').trim() || null,
    published_at: raw.published_at ?? null,
    retrieved_at: raw.retrieved_at ?? Date.now(),
    benchmark: String(raw.benchmark ?? '').trim() || null,
    version: String(raw.version ?? '').trim() || null,
    model: String(raw.model ?? '').trim() || null,
    harness: String(raw.harness ?? '').trim() || null,
    dataset: String(raw.dataset ?? '').trim() || null,
    score: typeof raw.score === 'number' && Number.isFinite(raw.score) ? raw.score : null,
    unit: String(raw.unit ?? '').trim() || null,
    direction: String(raw.direction ?? '').trim() || null,
    sample_size:
      typeof raw.sample_size === 'number' && Number.isFinite(raw.sample_size) && raw.sample_size > 0
        ? Math.trunc(raw.sample_size)
        : null,
    confidence_interval: String(raw.confidence_interval ?? '').trim() || null,
    source: String(raw.source ?? '').trim() || null,
    budget: raw.budget ?? null,
    project: defaultProject,
  };

  // Обязательные поля.
  for (const field of REQUIRED_FIELDS) {
    if (!evidence[field]) {
      errors.push(`Отсутствует обязательное поле: ${field}`);
    }
  }

  // URL должен быть валидным.
  if (evidence.url) {
    try {
      new URL(evidence.url);
    } catch {
      errors.push(`URL некорректен: ${evidence.url}`);
    }
  }

  // score ∈ [0,1] (нормализованная доля).
  if (evidence.score !== null && (evidence.score < 0 || evidence.score > 1)) {
    errors.push(`score должен быть в [0,1], получено ${evidence.score}`);
  }

  // direction — допустимое значение или null.
  if (evidence.direction && !VALID_DIRECTIONS.has(evidence.direction)) {
    warnings.push(`direction "${evidence.direction}" не распознан; ожидается higher-better|lower-better`);
  }

  // published_at — валидная дата, если задана.
  if (evidence.published_at && isNaN(Date.parse(evidence.published_at))) {
    errors.push(`published_at некорректна: ${evidence.published_at}`);
  }

  const ok = errors.length === 0;

  return {
    ok,
    evidence,
    errors,
    warnings,
    status: ok ? EVIDENCE_STATUS.new : EVIDENCE_STATUS.invalid,
  };
}

/**
 * Проверить дубликат evidence по evidence_id и по набору ключевых полей
 * (source + model + version + benchmark + harness).
 * Возвращает { isDuplicate, duplicateOf }.
 *
 * @param {object} candidate — валидированное evidence.
 * @param {Array} existing — уже импортированные evidence.
 * @returns {Object}
 */
export function findDuplicate(candidate, existing = []) {
  // Точный дубликат по evidence_id.
  const byId = existing.find((e) => e.evidence_id === candidate.evidence_id);
  if (byId) return { isDuplicate: true, duplicateOf: byId, reason: 'совпадает evidence_id' };

  // Дубликат по ключевым полям (один и тот же источник, модель, версия, бенчмарк, дата).
  const byKey = existing.find(
    (e) =>
      e.source === candidate.source &&
      e.model === candidate.model &&
      e.version === candidate.version &&
      e.benchmark === candidate.benchmark &&
      e.harness === candidate.harness,
  );
  if (byKey) {
    return { isDuplicate: true, duplicateOf: byKey, reason: 'совпадают источник, модель, версия, бенчмарк, хarnес' };
  }

  return { isDuplicate: false };
}

/**
 * Подготовить пакет evidence к записи в Supabase (таблица an_external_evidence).
 * Выполняет валидацию, дедупликацию и нормализацию.
 * Возвращает { imported, duplicates, invalid, records, errors }.
 *
 * @param {Array} rawList — список сырых evidence.
 * @param {Array} existing — уже существующие evidence (для дедупликации).
 * @param {object} opts — { defaultProject, dedupeByKey }
 * @returns {Object}
 */
export function prepareEvidenceBatch(rawList, existing = [], { defaultProject = 'ocw', dedupeByKey = true } = {}) {
  const imported = [];
  const duplicates = [];
  const invalid = [];
  const errors = [];
  const records = [];

  const now = Date.now();
  const seenIds = new Set(existing.map((e) => e.evidence_id).filter(Boolean));

  for (const raw of rawList ?? []) {
    const validation = validateEvidence(raw, { defaultProject });
    if (!validation.ok) {
      invalid.push({ raw, errors: validation.errors, warnings: validation.warnings });
      errors.push(...validation.errors.map((e) => `evidence ${raw.evidence_id ?? '<нет id>'}: ${e}`));
      continue;
    }

    const evidence = validation.evidence;
    if (!evidence.evidence_id) {
      evidence.evidence_id = makeEvidenceId(evidence);
    }
    evidence.retrieved_at = evidence.retrieved_at || now;

    // Дедупликация.
    if (dedupeByKey) {
      const dup = findDuplicate(evidence, existing);
      if (dup.isDuplicate) {
        duplicates.push({ evidence, duplicateOf: dup.duplicateOf, reason: dup.reason });
        continue;
      }
      if (seenIds.has(evidence.evidence_id)) {
        duplicates.push({ evidence, duplicateOf: null, reason: 'дубликат evidence_id в этом пакете' });
        continue;
      }
      seenIds.add(evidence.evidence_id);
    }

    // Нормализованная запись для an_external_evidence.
    const record = {
      evidence_id: evidence.evidence_id,
      project: evidence.project,
      url: evidence.url,
      publisher: evidence.publisher || null,
      published_at: evidence.published_at || null,
      retrieved_at: evidence.retrieved_at,
      benchmark: evidence.benchmark || null,
      version: evidence.version || null,
      model: evidence.model || null,
      score: evidence.score,
      sample_size: evidence.sample_size || null,
      confidence_interval: evidence.confidence_interval || null,
      // harness/dataset/source/budget храним в метаданных (jsonb не в схеме — через комментарии/поля).
      _meta: {
        harness: evidence.harness || null,
        dataset: evidence.dataset || null,
        source: evidence.source || null,
        budget: evidence.budget || null,
        direction: evidence.direction || null,
        unit: evidence.unit || null,
      },
      warnings: validation.warnings,
    };

    imported.push(evidence);
    records.push(record);
    existing.push(evidence); // для дедупликации внутри пакета
  }

  return {
    imported: imported.length,
    duplicates: duplicates.length,
    invalid: invalid.length,
    records,
    importedEvidence: imported,
    duplicatesDetail: duplicates,
    invalidDetail: invalid,
    errors,
  };
}

/**
 * Проверить, что evidence сопоставимо с целевой моделью (точная модель+версия+harness).
 * Используется при фильтрации для computeQexternal.
 *
 * @param {object} e — evidence.
 * @param {object} target — { model, version, harness, benchmark?, dataset?, direction? }
 * @returns {boolean}
 */
export function isComparable(e, target = {}) {
  if (e.model && target.model && e.model !== target.model) return false;
  if (e.version && target.version && e.version !== target.version) return false;
  if (e.harness && target.harness && e.harness !== target.harness) return false;
  if (e.benchmark && target.benchmark && e.benchmark !== target.benchmark) return false;
  if (target.direction && e.direction && e.direction !== target.direction) return false;
  return typeof e.score === 'number' && Number.isFinite(e.score);
}
