/**
 * quality-store.mjs
 *
 * Хранение качества моделей через #761 в Supabase (не SQLite pack server).
 * Таблицы аналитики (миграции 003/004/005):
 *   an_external_evidence — внешние свидетельства (#674 п.1);
 *   an_benchmark_runs — прогоны наших кейсов (#674 п.2);
 *   an_benchmark_results — результаты кейсов (#674 п.2);
 *   an_aggregates — предвычисленные агрегаты качества (#674 п.4);
 *   an_policy_versions — версии policy качества (#674 п.4).
 *
 * Запись — через service-role ключ только на сервере. Чтение — через безопасные
 * представления/таблицы с фильтром project. При недоступности Supabase — честный
 * статус SOURCE_UNAVAILABLE, без скрытого фоллбэка.
 *
 * node: только, без npm-зависимостей.
 */

import { HttpError } from './util.mjs';

/** Базовые заголовки Supabase REST (service-role на сервере). */
function supabaseHeaders(serviceRoleKey) {
  return {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Prefer: 'resolution=merge-duplicates, return=representation',
  };
}

/** Проверка ответа Supabase REST. */
async function checkSupabaseResponse(res, op) {
  const body = await res.text().catch(() => '');
  if (!res.ok) {
    const code = res.status >= 500 ? 'SOURCE_UNAVAILABLE' : undefined;
    throw new HttpError(
      res.status >= 500 ? 503 : res.status,
      `Supabase ${op} failed: ${res.status} ${body.slice(0, 200)}`,
      code,
    );
  }
  try {
    return JSON.parse(body || 'null');
  } catch {
    return body;
  }
}

/** POST в таблицу Supabase с on_conflict (merge-duplicates). */
async function supabaseInsert(rest, headers, table, rows, conflictColumns) {
  const qs = new URLSearchParams();
  if (conflictColumns) qs.set('on_conflict', conflictColumns);
  const res = await fetch(`${rest}/${table}?${qs}`, {
    method: 'POST',
    headers: { ...headers, Prefer: 'resolution=merge-duplicates, return=representation' },
    body: JSON.stringify(Array.isArray(rows) ? rows : [rows]),
  });
  return checkSupabaseResponse(res, `POST ${table}`);
}

/** GET из таблицы/представления Supabase с фильтрами, сортировкой и cursor-пагинацией. */
async function supabaseGet(rest, headers, table, { select = '*', filters, order, cursor, limit, offset } = {}) {
  const qs = new URLSearchParams();
  qs.set('select', select);
  if (filters) {
    for (const [k, v] of Object.entries(filters)) {
      if (v === undefined || v === null || v === '') continue;
      qs.set(k, `eq.${String(v)}`);
    }
  }
  if (order) qs.set('order', order);
  if (cursor) {
    try {
      const c = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      for (const [k, v] of Object.entries(c)) {
        if (v !== undefined && v !== null) qs.set(k, `lt.${v}`);
      }
    } catch {
      throw new HttpError(400, 'Некорректный cursor пагинации');
    }
  }
  if (limit !== undefined) qs.set('limit', String(Math.trunc(limit)));
  if (offset !== undefined) qs.set('offset', String(Math.trunc(offset)));

  const res = await fetch(`${rest}/${table}?${qs}`, { headers });
  const data = await checkSupabaseResponse(res, `GET ${table}`);
  const contentRange = res.headers.get('content-range') ?? '';
  const totalM = /\/(\d+)$/.exec(contentRange);
  const total = totalM ? Number(totalM[1]) : Array.isArray(data) ? data.length : 0;
  return { rows: Array.isArray(data) ? data : [], total };
}

/**
 * Конфигурация хранилища качества.
 */
export function qualityStoreConfig(env = process.env) {
  const supabaseUrl = env.OCW_ANALYTICS_SUPABASE_URL ?? '';
  const serviceRoleKey = env.OCW_ANALYTICS_SUPABASE_SERVICE_ROLE_KEY ?? '';
  const project = env.OCW_QUALITY_PROJECT ?? 'ocw';
  return {
    supabaseUrl,
    serviceRoleKey,
    project,
    hasCredentials: Boolean(supabaseUrl && serviceRoleKey),
    rest: supabaseUrl ? `${supabaseUrl.replace(/\/$/, '')}/rest/v1` : '',
  };
}

/**
 * Создать хранилище качества.
 * @param {object} config — из qualityStoreConfig().
 * @returns {object} методы импорта evidence, прогона бенчмарков, чтения профиля.
 */
export function openQualityStore(config = {}) {
  const cfg = {
    supabaseUrl: config.supabaseUrl || '',
    serviceRoleKey: config.serviceRoleKey || '',
    project: config.project || 'ocw',
    hasCredentials: Boolean(config.supabaseUrl && config.serviceRoleKey),
    rest: config.supabaseUrl ? `${config.supabaseUrl.replace(/\/$/, '')}/rest/v1` : '',
  };

  // ---------------------------------------------------------------- внешние evidence

  /** Импортировать пакет внешних evidence в an_external_evidence. */
  async function importEvidence(rawList, _opts = {}) {
    if (!cfg.hasCredentials) {
      return {
        ok: false,
        code: 'SOURCE_UNAVAILABLE',
        reason: 'Supabase credentials not configured для записи evidence',
        imported: 0,
        duplicates: 0,
        invalid: 0,
      };
    }

    // 기존 записи для дедупликации.
    let existing = [];
    try {
      const cur = await supabaseGet(cfg.rest, supabaseHeaders(cfg.serviceRoleKey), 'an_external_evidence', {
        filters: { project: cfg.project },
        select: 'evidence_id,source,model,version,benchmark,harness',
        limit: 10000,
      });
      existing = cur.rows;
    } catch (e) {
      if (e.extra === 'SOURCE_UNAVAILABLE') throw e;
      // При ошибке чтения продолжаем без существующих записей (дедупликация только внутри пакета).
      existing = [];
    }

    const { importEvidence: prepare } = await import('./evidence.mjs').then((m) => m);
    const prepared = prepare.prepareEvidenceBatch(rawList, existing, {
      defaultProject: cfg.project,
      dedupeByKey: true,
    });

    if (prepared.records.length > 0) {
      // Убираем служебное поле _meta перед записью (не часть схемы an_external_evidence).
      const cleanRecords = prepared.records.map(({ _meta, ...rest }) => rest);
      await supabaseInsert(
        cfg.rest,
        supabaseHeaders(cfg.serviceRoleKey),
        'an_external_evidence',
        cleanRecords,
        'evidence_id',
      );
    }

    return {
      ok: true,
      imported: prepared.imported,
      duplicates: prepared.duplicates,
      invalid: prepared.invalid,
      errors: prepared.errors,
      records: prepared.importedEvidence,
    };
  }

  /** Список внешних evidence для проекта (с опциональной фильтровкой по модели). */
  async function listEvidence({ model, version, benchmark, limit = 100 } = {}) {
    if (!cfg.hasCredentials) {
      throw new HttpError(503, 'Аналитика не настроена (нет credentials)', 'SOURCE_UNAVAILABLE');
    }
    const filters = { project: cfg.project };
    if (model) filters.model = model;
    if (version) filters.version = version;
    if (benchmark) filters.benchmark = benchmark;
    return supabaseGet(cfg.rest, supabaseHeaders(cfg.serviceRoleKey), 'an_external_evidence', {
      filters,
      order: 'retrieved_at.desc,id.desc',
      limit,
    });
  }

  // ---------------------------------------------------------------- прогоны бенчмарков

  /** Записать прогон бенчмарка (an_benchmark_runs). */
  async function recordRun(run) {
    if (!cfg.hasCredentials) {
      return { ok: false, code: 'SOURCE_UNAVAILABLE', reason: 'Supabase credentials not configured' };
    }
    if (!run.run_id || !run.project || !run.model) {
      throw new HttpError(400, 'run: run_id, project и модель обязательны');
    }
    await supabaseInsert(cfg.rest, supabaseHeaders(cfg.serviceRoleKey), 'an_benchmark_runs', run, 'run_id');
    return { ok: true, run_id: run.run_id };
  }

  /** Записать результаты кейсов прогона (an_benchmark_results). */
  async function recordResults(results) {
    if (!cfg.hasCredentials) {
      return { ok: false, code: 'SOURCE_UNAVAILABLE', reason: 'Supabase credentials not configured' };
    }
    if (!Array.isArray(results) || results.length === 0) {
      return { ok: true, inserted: 0 };
    }
    // Убираем служебное поле _meta.
    const clean = results.map(({ _meta, ...rest }) => rest);
    await supabaseInsert(cfg.rest, supabaseHeaders(cfg.serviceRoleKey), 'an_benchmark_results', clean);
    return { ok: true, inserted: clean.length };
  }

  /** Список прогонов для модели/проекта. */
  async function listRuns({ model, status, limit = 50 } = {}) {
    if (!cfg.hasCredentials) {
      throw new HttpError(503, 'Аналитика не настроена (нет credentials)', 'SOURCE_UNAVAILABLE');
    }
    const filters = { project: cfg.project };
    if (model) filters.model = model;
    if (status) filters.status = status;
    return supabaseGet(cfg.rest, supabaseHeaders(cfg.serviceRoleKey), 'an_benchmark_runs', {
      filters,
      order: 'started_at.desc,id.desc',
      limit,
    });
  }

  /** Результаты кейсов прогона. */
  async function listResults({ runId, caseId, model, limit = 100 } = {}) {
    if (!cfg.hasCredentials) {
      throw new HttpError(503, 'Аналитика не настроена (нет credentials)', 'SOURCE_UNAVAILABLE');
    }
    const filters = { project: cfg.project };
    if (runId) filters.run_id = runId;
    if (caseId) filters.case_id = caseId;
    if (model) filters.model = model;
    return supabaseGet(cfg.rest, supabaseHeaders(cfg.serviceRoleKey), 'an_benchmark_results', {
      filters,
      order: 'created_at.desc,id.desc',
      limit,
    });
  }

  // ---------------------------------------------------------------- агрегаты качества

  /** Записать/обновить агрегат качества (an_aggregates). */
  async function upsertAggregate(aggregate) {
    if (!cfg.hasCredentials) {
      return { ok: false, code: 'SOURCE_UNAVAILABLE', reason: 'Supabase credentials not configured' };
    }
    const required = ['project', 'period', 'period_start', 'period_end'];
    for (const f of required) {
      if (aggregate[f] === undefined || aggregate[f] === null) {
        throw new HttpError(400, `aggregate: поле ${f} обязательно`);
      }
    }
    await supabaseInsert(
      cfg.rest,
      supabaseHeaders(cfg.serviceRoleKey),
      'an_aggregates',
      aggregate,
      'project,period,period_start,model,endpoint,executor,profile',
    );
    return { ok: true };
  }

  /** Версии policy качества. */
  async function listPolicyVersions({ limit = 50 } = {}) {
    if (!cfg.hasCredentials) {
      throw new HttpError(503, 'Аналитика не настроена (нет credentials)', 'SOURCE_UNAVAILABLE');
    }
    return supabaseGet(cfg.rest, supabaseHeaders(cfg.serviceRoleKey), 'an_policy_versions', {
      filters: { project: cfg.project },
      order: 'effective_at.desc',
      limit,
    });
  }

  /** Записать/обновить снимок рейтинга Q/R/S (an_rating_snapshots) по snapshot_id. */
  async function upsertRatingSnapshot(snapshot) {
    if (!cfg.hasCredentials) {
      return { ok: false, code: 'SOURCE_UNAVAILABLE', reason: 'Supabase credentials not configured' };
    }
    if (!snapshot.snapshot_id || !snapshot.project) {
      throw new HttpError(400, 'snapshot: snapshot_id и project обязательны');
    }
    await supabaseInsert(cfg.rest, supabaseHeaders(cfg.serviceRoleKey), 'an_rating_snapshots', snapshot, 'snapshot_id');
    return { ok: true, snapshot_id: snapshot.snapshot_id };
  }

  return {
    config: { ...cfg, hasCredentials: cfg.hasCredentials },
    isEnabled: () => cfg.hasCredentials,
    importEvidence,
    listEvidence,
    recordRun,
    recordResults,
    listRuns,
    listResults,
    upsertAggregate,
    upsertRatingSnapshot,
    listPolicyVersions,
  };
}
