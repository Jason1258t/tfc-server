/**
 * Клиентский порт чтения аналитики OpenCode Worker ← Supabase (проект OpenCode Worker Analytics).
 *
 * Схема Jason: client → OCW analysis client adapter → Supabase DB.
 * Читает ТОЛЬКО безопасные read-представления и агрегаты (analytics.v_*), через service-role ключ на сервере.
 * service-role ключ никогда не попадает в браузер/раннер/логи — сервер делает запрос от своего имени.
 * Изоляция по project: клиент передаёт project, сервер фильтрует строки своего project.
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
    Prefer: 'return=representation',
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

/** GET из таблицы/представления Supabase с фильтрами, сортировкой и cursor-пагинацией. */
async function analyticsGet(rest, headers, table, { select = '*', filters, order, cursor, limit, offset } = {}) {
  const qs = new URLSearchParams();
  qs.set('select', select);
  if (filters) {
    for (const [k, v] of Object.entries(filters)) {
      if (v === undefined || v === null || v === '') continue;
      qs.set(k, `eq.${String(v)}`);
    }
  }
  if (order) qs.set('order', order);
  // Cursor: (occurred_at, id) < cursor — страница «до» указанной точки (сортировка desc).
  if (cursor) {
    try {
      const c = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      if (c.occurred_at !== undefined) qs.set('occurred_at', `lt.${new Date(c.occurred_at).toISOString()}`);
      if (c.id !== undefined) qs.set('id', `lt.${c.id}`);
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

  let nextCursor = null;
  const rows = Array.isArray(data) ? data : [];
  if (rows.length > 0 && (limit === undefined || rows.length === Math.trunc(limit))) {
    const last = rows[rows.length - 1];
    nextCursor = Buffer.from(
      JSON.stringify({ occurred_at: last.occurred_at ?? last.started_at ?? last.created_at, id: last.id }),
    ).toString('base64url');
  }

  return { rows, total, nextCursor };
}

/** Парсит курсор из query-параметра. */
function parseCursor(value) {
  if (!value) return null;
  try {
    return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    throw new HttpError(400, 'Некорректный cursor пагинации');
  }
}

/** Отбор допустимых фильтров чтения (без секретов, без production-полей). */
const READ_FILTER_KEYS = new Set([
  'project',
  'model',
  'endpoint',
  'profile',
  'policy_version',
  'event_type',
  'origin',
  'outcome',
  'status',
  'executor',
  'task_id',
  'attempt_id',
  'session_id',
]);

function readFilters(query) {
  const filters = {};
  for (const k of READ_FILTER_KEYS) {
    const v = query.get(k);
    if (v !== null) filters[k] = v;
  }
  return filters;
}

export function openAnalyticsClient(config = {}) {
  const supabaseUrl = config.supabaseUrl || '';
  const serviceRoleKey = config.serviceRoleKey || '';
  const hasCredentials = Boolean(supabaseUrl && serviceRoleKey);
  const rest = `${supabaseUrl.replace(/\/$/, '')}/rest/v1`;
  const headers = supabaseHeaders(serviceRoleKey);

  /** Безопасное чтение сырьевых событий генерации (через таблицу с фильтром project). */
  async function readRawEvents(query) {
    if (!hasCredentials) throw new HttpError(503, 'Аналитика не настроена (нет credentials)', 'SOURCE_UNAVAILABLE');
    const filters = readFilters(query);
    if (!filters.project) throw new HttpError(400, 'Нужен параметр project');
    const limit = query.get('limit') ? Number(query.get('limit')) : undefined;
    const offset = query.get('offset') ? Number(query.get('offset')) : undefined;
    const cursor = parseCursor(query.get('cursor'));
    return analyticsGet(rest, headers, 'an_raw_events', {
      filters,
      order: 'occurred_at.desc,id.desc',
      cursor,
      limit,
      offset,
    });
  }

  /** Сводные метрики по проекту (через безопасное представление). */
  async function readMetrics(query) {
    if (!hasCredentials) throw new HttpError(503, 'Аналитика не настроена (нет credentials)', 'SOURCE_UNAVAILABLE');
    const filters = readFilters(query);
    if (!filters.project) throw new HttpError(400, 'Нужен параметр project');
    return analyticsGet(rest, headers, 'v_client_metrics', { filters, limit: 1 });
  }

  /** Попытки исполнения по проекту (через безопасное представление). */
  async function readAttempts(query) {
    if (!hasCredentials) throw new HttpError(503, 'Аналитика не настроена (нет credentials)', 'SOURCE_UNAVAILABLE');
    const filters = readFilters(query);
    if (!filters.project) throw new HttpError(400, 'Нужен параметр project');
    const limit = query.get('limit') ? Number(query.get('limit')) : undefined;
    const offset = query.get('offset') ? Number(query.get('offset')) : undefined;
    const cursor = parseCursor(query.get('cursor'));
    return analyticsGet(rest, headers, 'v_client_attempts', {
      filters,
      order: 'started_at.desc,id.desc',
      cursor,
      limit,
      offset,
    });
  }

  /** Сессии по проекту (через безопасное представление). */
  async function readSessions(query) {
    if (!hasCredentials) throw new HttpError(503, 'Аналитика не настроена (нет credentials)', 'SOURCE_UNAVAILABLE');
    const filters = readFilters(query);
    if (!filters.project) throw new HttpError(400, 'Нужен параметр project');
    const limit = query.get('limit') ? Number(query.get('limit')) : undefined;
    const offset = query.get('offset') ? Number(query.get('offset')) : undefined;
    const cursor = parseCursor(query.get('cursor'));
    return analyticsGet(rest, headers, 'v_client_sessions', {
      filters,
      order: 'started_at.desc,id.desc',
      cursor,
      limit,
      offset,
    });
  }

  /** Предвычисленные агрегаты 7д/30д по проекту (через безопасное представление). */
  async function readAggregates(query) {
    if (!hasCredentials) throw new HttpError(503, 'Аналитика не настроена (нет credentials)', 'SOURCE_UNAVAILABLE');
    const filters = readFilters(query);
    if (!filters.project) throw new HttpError(400, 'Нужен параметр project');
    const limit = query.get('limit') ? Number(query.get('limit')) : undefined;
    const offset = query.get('offset') ? Number(query.get('offset')) : undefined;
    return analyticsGet(rest, headers, 'v_aggregates_by_project', { filters, limit, offset });
  }

  /** Версии policy (справочник). */
  async function readPolicyVersions(query) {
    if (!hasCredentials) throw new HttpError(503, 'Аналитика не настроена (нет credentials)', 'SOURCE_UNAVAILABLE');
    const filters = readFilters(query);
    const limit = query.get('limit') ? Number(query.get('limit')) : undefined;
    return analyticsGet(rest, headers, 'an_policy_versions', { filters, order: 'effective_at.desc', limit });
  }

  /** Снимки рейтингов Q/R/S по проекту (через безопасное представление).
   *  Поддерживает фильтры project/model/endpoint/profile/policy_version,
   *  сортировку, cursor-пагинацию, limit/offset.
   */
  async function readRatingSnapshots(query) {
    if (!hasCredentials) throw new HttpError(503, 'Аналитика не настроена (нет credentials)', 'SOURCE_UNAVAILABLE');
    const filters = readFilters(query);
    if (!filters.project) throw new HttpError(400, 'Нужен параметр project');
    const limit = query.get('limit') ? Number(query.get('limit')) : undefined;
    const offset = query.get('offset') ? Number(query.get('offset')) : undefined;
    const cursor = parseCursor(query.get('cursor'));
    return analyticsGet(rest, headers, 'v_rating_snapshots_by_project', {
      filters,
      order: 'measured_at.desc,id.desc',
      cursor,
      limit,
      offset,
    });
  }

  return {
    config: { hasCredentials, supabaseUrl: supabaseUrl || null },
    isEnabled: () => hasCredentials,
    readRawEvents,
    readMetrics,
    readAttempts,
    readSessions,
    readAggregates,
    readPolicyVersions,
    readRatingSnapshots,
  };
}
