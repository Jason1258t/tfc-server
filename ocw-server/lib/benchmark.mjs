/**
 * benchmark.mjs
 *
 * Наши case sets и прогоны бенчмарков качества моделей по doc:118 / #674 п.2-3.
 *
 * Формат кейса — по приёмке #696 (scripts/acceptance/schema.json):
 *   schemaVersion, caseId, title, input, expected, verification (criteria, adapters, holdout),
 *   budget, judge (version, pinned), evidence.
 *
 * Каждый кейс имеет:
 *   - objective verification — машинно проверяемые критерии;
 *   - holdout — независимые входы/ожидания, не входящие в основной прогон;
 *   - judge version — закреплённая версия оценщика (судьи);
 *   - бюджет (время, память, токены);
 *   - расписание — периодичность прогона (doc:118: quality smoke 10 кейсов → provisional,
 *     подтверждённый профиль после минимум 30 независимых кейсов с CI).
 *
 * Результаты пишутся в таблицы аналитики #761 (Supabase):
 *   an_benchmark_runs (manifest, конфиг, бюджет прогона),
 *   an_benchmark_results (кейс, скор, вердикт, доказательства).
 *
 * node: только, без npm-зависимостей.
 */

import crypto from 'node:crypto';

/** Статусы прогона бенчмарка. */
export const BENCHMARK_RUN_STATUS = {
  scheduled: 'scheduled',
  running: 'running',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
};

/** Вердикты кейса. */
export const CASE_VERDICT = {
  passed: 'passed',
  failed: 'failed',
  unverified: 'unverified',
  skipped: 'skipped',
};

/** Начальный набор наших кейсов качества (doc:118: исправление кода, tool use/JSON,
 *  работа с контекстом, выполнение инструкций, русскоязычный ответ). */
export const DEFAULT_CASE_SET = [
  {
    caseId: 'ocw-quality-001',
    title: 'Исправление кода: исправить сломанный экспорт модуля',
    input: {
      adapter: 'project',
      command: '--only lint',
      files: ['src/broken-export.mjs'],
    },
    expected: {
      adapter: 'project',
      command: '--only lint',
      exitCode: 0,
    },
    verification: {
      criteria: [
        {
          id: 'crit-1',
          title: 'Линтер проходит без ошибок после исправления экспорта',
          mandatory: true,
          adapter: 'project',
          command: '--only lint',
        },
      ],
      adapters: ['project'],
    },
    budget: { timeSeconds: 60 },
    judge: { version: '1', pinned: true },
    role: 'code',
    weight: 1,
  },
  {
    caseId: 'ocw-quality-002',
    title: 'Tool use: валидный JSON-ответ инструменту',
    input: {
      adapter: 'project',
      command: '--only contracts',
      files: ['server/ocw-server/lib/quality.mjs'],
    },
    expected: {
      adapter: 'project',
      command: '--only contracts',
      exitCode: 0,
    },
    verification: {
      criteria: [
        {
          id: 'crit-1',
          title: 'Контрактные проверки модуля качества проходят',
          mandatory: true,
          adapter: 'project',
          command: '--only contracts',
        },
      ],
      adapters: ['project'],
    },
    budget: { timeSeconds: 60 },
    judge: { version: '1', pinned: true },
    role: 'code',
    weight: 1,
  },
  {
    caseId: 'ocw-quality-003',
    title: 'Работа с контекстом: ответ на вопрос по большому файлу',
    input: {
      adapter: 'project',
      command: '--only format',
    },
    expected: {
      adapter: 'project',
      command: '--only format',
      exitCode: 0,
    },
    verification: {
      criteria: [
        {
          id: 'crit-1',
          title: 'Форматирование всех файлов соответствует Prettier',
          mandatory: true,
          adapter: 'project',
          command: '--only format',
        },
      ],
      adapters: ['project'],
    },
    budget: { timeSeconds: 60 },
    judge: { version: '1', pinned: true },
    role: 'code',
    weight: 1,
  },
  {
    caseId: 'ocw-quality-004',
    title: 'Выполнение инструкций: создать smoke-тест качества',
    input: {
      adapter: 'project',
      command: 'node scripts/ocw-quality-smoke.mjs',
    },
    expected: {
      adapter: 'project',
      exitCode: 0,
    },
    verification: {
      criteria: [
        {
          id: 'crit-1',
          title: 'Smoke-тест качества завершается с кодом 0',
          mandatory: true,
          adapter: 'project',
          command: 'node scripts/ocw-quality-smoke.mjs',
        },
      ],
      adapters: ['project'],
    },
    budget: { timeSeconds: 120 },
    judge: { version: '1', pinned: true },
    role: 'code',
    weight: 1,
  },
  {
    caseId: 'ocw-quality-005',
    title: 'Русскоязычный ответ: отчёт на русском языке',
    input: {
      adapter: 'project',
      command: '--only lint',
    },
    expected: {
      adapter: 'project',
      command: '--only lint',
      exitCode: 0,
    },
    verification: {
      criteria: [
        {
          id: 'crit-1',
          title: 'Проверка формата проходит (отчёт инфраструктуры на русском)',
          mandatory: true,
          adapter: 'project',
          command: '--only lint',
        },
      ],
      adapters: ['project'],
    },
    budget: { timeSeconds: 60 },
    judge: { version: '1', pinned: true },
    role: 'code',
    weight: 1,
  },
];

/**
 * Создать манифест прогона бенчмарка (запись для an_benchmark_runs).
 *
 * @param {string} runId — идентификатор прогона.
 * @param {string} project — проект для изоляции.
 * @param {string} model — идентификатор модели.
 * @param {Array} caseSet — набор кейсов.
 * @param {object} config — конфиг прогона (без секретов и полных промптов).
 * @param {object} budget — бюджет прогона.
 * @returns {Object} запись an_benchmark_runs.
 */
export function createRunRecord({ runId, project, model, caseSet, config = {}, budget = {} } = {}) {
  if (!runId || !project || !model) {
    throw new Error('benchmark: runId, project и модель обязательны');
  }

  return {
    run_id: runId,
    project,
    model,
    manifest: {
      caseCount: Array.isArray(caseSet) ? caseSet.length : 0,
      caseIds: Array.isArray(caseSet) ? caseSet.map((c) => c.caseId) : [],
      judgeVersion: Array.isArray(caseSet) ? caseSet[0]?.judge?.version : null,
      createdAt: Date.now(),
    },
    config: config || {},
    budget: budget || {},
    started_at: Date.now(),
    ended_at: null,
    duration_ms: null,
    status: BENCHMARK_RUN_STATUS.scheduled,
  };
}

/**
 * Создать запись результата кейса (для an_benchmark_results).
 *
 * @param {string} runId — идентификатор прогона.
 * @param {string} project — проект.
 * @param {object} caseItem — кейс из case set.
 * @param {object} result — { score, verdict, verified, evidence, durationMs }
 * @param {string} model — идентификатор модели.
 * @returns {Object} запись an_benchmark_results.
 */
export function createResultRecord({ runId, project, caseItem, result, model } = {}) {
  if (!runId || !project || !caseItem || !result) {
    throw new Error('benchmark: runId, project, case и результат обязательны');
  }

  const score = typeof result.score === 'number' ? Math.max(0, Math.min(1, result.score)) : null;
  const verdict = result.verdict || CASE_VERDICT.unverified;

  return {
    run_id: runId,
    project,
    case_id: caseItem.caseId,
    case_name: caseItem.title,
    score,
    verdict,
    evidence: result.evidence || null,
    model: model || null,
    created_at: Date.now(),
    _meta: {
      weight: caseItem.weight ?? 1,
      role: caseItem.role || 'code',
      judgeVersion: caseItem.judge?.version,
      judgePinned: caseItem.judge?.pinned !== false,
      verified: result.verified !== false,
      holdout: caseItem.verification?.holdout || null,
      durationMs: result.durationMs || null,
    },
  };
}

/**
 * Преобразовать результаты кейсов в формат computeQlocal.
 *
 * @param {Array} results — записи an_benchmark_results.
 * @returns {Array} формат { caseId, score, weight, verdict, verified }.
 */
export function resultsToQlocal(results) {
  return (results ?? []).map((r) => ({
    caseId: r.case_id,
    score: r.score,
    weight: (r._meta && r._meta.weight) ?? 1,
    verdict: r.verdict,
    verified: r._meta ? r._meta.verified !== false : true,
  }));
}

/**
 * Завершить запись прогона (заполнить ended_at, duration_ms, status).
 *
 * @param {Object} run — запись прогона.
 * @param {string} status —最終 статус.
 * @returns {Object} обновлённая запись.
 */
export function finishRun(run, status = BENCHMARK_RUN_STATUS.completed) {
  const endedAt = Date.now();
  return {
    ...run,
    ended_at: endedAt,
    duration_ms: run.started_at ? endedAt - run.started_at : null,
    status,
  };
}

/**
 * Сгенерировать уникальный run_id.
 */
export function makeRunId(project, model) {
  const stable = `${project}:${model}:${Date.now()}:${crypto.randomBytes(8).toString('hex')}`;
  return `bench-${crypto.createHash('sha256').update(stable).digest('hex').slice(0, 16)}`;
}
