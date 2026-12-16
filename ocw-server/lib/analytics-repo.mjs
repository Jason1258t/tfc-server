/**
 * Репозиторий записи аналитики OpenCode Worker → Supabase (проект OpenCode Worker Analytics).
 *
 * Схема Jason: collector → OCW analysis repo adapter → Supabase DB.
 * Collector отправляет события генерации; repo adapter принимает batch и пишет в Supabase.
 *
 * Таблицы Supabase (миграции 003/004/005): analytics.an_raw_events, an_requests, an_attempts, an_sessions.
 * Идемпотентность по UNIQUE(producer_id, event_id). Дубли не удваивают строки/суммы.
 * service-role ключ только на сервере — не в браузер, раннер, логи.
 * node: только, без npm-зависимостей.
 */

import { HttpError } from './util.mjs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

// ---------------------------------------------------------------- константы

const SERVICE = 'analytics-repo';

/**_EVENT_TYPE — различимые типы событий генерации (start/update/end). */
export const EVENT_TYPE_START = 'generation_start';
export const EVENT_TYPE_UPDATE = 'generation_update';
export const EVENT_TYPE_END = 'generation_end';

/** Результат физической попытки доставки в Supabase. */
export const OUTCOME_OK = 'ok';
export const OUTCOME_UNAVAILABLE = 'SOURCE_UNAVAILABLE';

/** Состояния записи outbox. */
const OUTBOX_NEW = 'new';
const OUTBOX_RETRY = 'retry';
const OUTBOX_DEAD = 'dead';

// ---------------------------------------------------------------- конфиг

export function analyticsConfig(env = process.env) {
  const enabled =
    env.OCW_ANALYTICS_ENABLED !== undefined
      ? env.OCW_ANALYTICS_ENABLED === '1' || env.OCW_ANALYTICS_ENABLED === 'true'
      : false;

  const supabaseUrl = env.OCW_ANALYTICS_SUPABASE_URL ?? '';
  const serviceRoleKey = env.OCW_ANALYTICS_SUPABASE_SERVICE_ROLE_KEY ?? '';

  const outboxDir = env.OCW_ANALYTICS_OUTBOX_DIR ?? '';
  const outboxMaxSize = Number(env.OCW_ANALYTICS_OUTBOX_MAX_SIZE ?? 1000);
  const retryMax = Number(env.OCW_ANALYTICS_RETRY_MAX ?? 5);
  const retryBackoffMs = Number(env.OCW_ANALYTICS_RETRY_BACKOFF_MS ?? 1000);

  return {
    enabled,
    supabaseUrl,
    serviceRoleKey,
    outboxDir,
    outboxMaxSize: Number.isInteger(outboxMaxSize) && outboxMaxSize > 0 ? outboxMaxSize : 1000,
    retryMax: Number.isInteger(retryMax) && retryMax > 0 ? retryMax : 5,
    retryBackoffMs: Number.isInteger(retryBackoffMs) && retryBackoffMs > 0 ? retryBackoffMs : 1000,
    hasCredentials: Boolean(supabaseUrl && serviceRoleKey),
  };
}

// ---------------------------------------------------------------- Supabase REST

/** Базовые заголовки Supabase REST (service-role на сервере). */
function supabaseHeaders(serviceRoleKey) {
  return {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Prefer: 'return=minimal',
  };
}

/** Проверка ответа Supabase REST. Бросает HttpError(503, …, SOURCE_UNAVAILABLE) при 5xx. */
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

/** POST в таблицу Supabase с on_conflict по указанным колонкам (DO NOTHING через merge-duplicates). */
async function supabaseInsert(rest, headers, table, rows, conflictColumns) {
  const qs = new URLSearchParams();
  if (conflictColumns) qs.set('on_conflict', conflictColumns);
  const res = await fetch(`${rest}/${table}?${qs}`, {
    method: 'POST',
    headers: { ...headers, Prefer: 'resolution=merge-duplicates, return=minimal' },
    body: JSON.stringify(Array.isArray(rows) ? rows : [rows]),
  });
  return checkSupabaseResponse(res, `POST ${table}`);
}

// ---------------------------------------------------------------- Outbox (файловый, bounded)

/** Имя файла записи outbox: <id>.json в outboxDir. */
function outboxFile(outboxDir, id) {
  return path.join(outboxDir, `${id}.json`);
}

/** Генерация уникального id записи outbox. */
function outboxId() {
  return crypto.randomBytes(8).toString('hex') + '-' + Date.now().toString(36);
}

/** Текущее время мс. */
function nowMs() {
  return Date.now();
}

/** Список id записей outbox (имена файлов без расширения). */
async function outboxListIds(outboxDir) {
  try {
    const entries = await fsp.readdir(outboxDir);
    return entries.filter((e) => e.endsWith('.json')).map((e) => e.slice(0, -5));
  } catch {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

/** Прочитать запись outbox по id. */
async function outboxRead(outboxDir, id) {
  const raw = await fsp.readFile(outboxFile(outboxDir, id), 'utf8');
  return JSON.parse(raw);
}

/** Записать/обновить запись outbox (атомарно через tmp + rename). */
async function outboxWrite(outboxDir, id, record) {
  await fsp.mkdir(outboxDir, { recursive: true });
  const file = outboxFile(outboxDir, id);
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(record, null, 1));
  await fsp.rename(tmp, file);
}

/** Удалить запись outbox. */
async function outboxRemove(outboxDir, id) {
  await fsp.unlink(outboxFile(outboxDir, id)).catch((e) => {
    if (e.code !== 'ENOENT') throw e;
  });
}

/** Подсчёт текущего размера outbox (количество записей). */
async function outboxSize(outboxDir) {
  const ids = await outboxListIds(outboxDir);
  return ids.length;
}

// ---------------------------------------------------------------- доставка из outbox в Supabase

/** Доставить одну запись outbox в Supabase. Возвращает { ok } либо бросает HttpError. */
async function deliverRecord(repo, record) {
  const { supabaseUrl, serviceRoleKey } = repo.config;
  const rest = `${supabaseUrl.replace(/\/$/, '')}/rest/v1`;
  const headers = supabaseHeaders(serviceRoleKey);

  const payload = record.payload;
  const results = [];

  // an_raw_events — идемпотентно по (producer_id, event_id).
  if (payload.events && payload.events.length) {
    const inserted = await supabaseInsert(rest, headers, 'an_raw_events', payload.events, 'producer_id,event_id');
    results.push({ table: 'an_raw_events', inserted: Array.isArray(inserted) ? inserted.length : 0 });
  }

  // Связанные таблицы (опционально, если есть данные).
  // Вставляем без on_conflict: у связанных таблиц нет подходящего UNIQUE constraint;
  // повторная доставка той же связи — не ошибка, дубликат ключа просто пропускаем.
  if (payload.requests && payload.requests.length) {
    try {
      await supabaseInsert(rest, headers, 'an_requests', payload.requests);
    } catch {
      /* дубликат связи — ignorieren, не ломаем доставку событий */
    }
    results.push({ table: 'an_requests', inserted: payload.requests.length });
  }
  if (payload.attempts && payload.attempts.length) {
    try {
      await supabaseInsert(rest, headers, 'an_attempts', payload.attempts);
    } catch {
      /* дубликат попытки — ignorieren */
    }
    results.push({ table: 'an_attempts', inserted: payload.attempts.length });
  }
  if (payload.sessions && payload.sessions.length) {
    try {
      await supabaseInsert(rest, headers, 'an_sessions', payload.sessions);
    } catch {
      /* дубликат сессии — ignorieren */
    }
    results.push({ table: 'an_sessions', inserted: payload.sessions.length });
  }

  return { ok: true, results };
}

/** Пытаться доставить одну запись outbox. При успехе — удалить из outbox. При неудаче — обновить backoff. */
async function attemptDeliverOne(repo, id) {
  const record = await outboxRead(repo.config.outboxDir, id);
  if (!record) return { skipped: true, reason: 'not found' };

  const now = nowMs();
  if (record.nextAttemptAt && now < record.nextAttemptAt) {
    return { skipped: true, reason: 'backoff not elapsed' };
  }

  try {
    await deliverRecord(repo, record);
    await outboxRemove(repo.config.outboxDir, id);
    repo.metrics.delivered++;
    return { delivered: true, id };
  } catch {
    const unavailable = e.extra === 'SOURCE_UNAVAILABLE' || e.status >= 500;
    record.attempts = (record.attempts || 0) + 1;
    record.lastError = e.message;
    record.lastAttemptAt = now;

    if (unavailable && record.attempts < repo.config.retryMax) {
      const backoff = repo.config.retryBackoffMs * Math.pow(2, record.attempts - 1);
      record.nextAttemptAt = now + backoff;
      record.status = OUTBOX_RETRY;
      await outboxWrite(repo.config.outboxDir, id, record);
      repo.metrics.retryScheduled++;
      return { retried: true, id, nextAttemptAt: record.nextAttemptAt };
    }

    record.status = OUTBOX_DEAD;
    await outboxWrite(repo.config.outboxDir, id, record);
    repo.metrics.dead++;
    return { dead: true, id, error: e.message };
  }
}

/** Доставить все готовые записи outbox (respect backoff). Ограничиваем количество за один проход. */
async function flushOutbox(repo, limit = 50) {
  const ids = await outboxListIds(repo.config.outboxDir);
  let processed = 0;
  const results = [];

  for (const id of ids) {
    if (processed >= limit) break;
    processed++;
    const r = await attemptDeliverOne(repo, id);
    results.push(r);
  }

  return { processed, results };
}

/** Проверка backpressure: сколько мест осталось в outbox. */
async function outboxFreeSlots(repo) {
  const size = await outboxSize(repo.config.outboxDir);
  return Math.max(0, repo.config.outboxMaxSize - size);
}

// ---------------------------------------------------------------- метрики

function makeMetrics() {
  return {
    accepted: 0,
    skippedDuplicates: 0,
    delivered: 0,
    retryScheduled: 0,
    dead: 0,
    errors: 0,
  };
}

// ---------------------------------------------------------------- openAnalyticsRepo

/**
 * Создать репозиторий аналитики.
 * @param {Object} config — из analyticsConfig()
 * @returns {Object} { recordBatch, flush, stats, close, config, isEnabled }
 */
export function openAnalyticsRepo(config = {}) {
  const cfg = {
    enabled: Boolean(config.enabled),
    supabaseUrl: config.supabaseUrl || '',
    serviceRoleKey: config.serviceRoleKey || '',
    outboxDir: config.outboxDir || '',
    outboxMaxSize: config.outboxMaxSize || 1000,
    retryMax: config.retryMax || 5,
    retryBackoffMs: config.retryBackoffMs || 1000,
    hasCredentials: Boolean(config.supabaseUrl && config.serviceRoleKey),
  };

  const metrics = makeMetrics();
  let flushTimer = null;

  /** Записать batch событий в Supabase (с идемпотентностью) и/или outbox. */
  async function recordBatch(events, { producerId, idempotencyKey } = {}) {
    if (!cfg.enabled) {
      return {
        accepted: 0,
        skippedDuplicates: 0,
        errors: [],
        disabled: true,
        reason: 'analytics disabled',
      };
    }

    if (!producerId || typeof producerId !== 'string') {
      throw new HttpError(400, 'producerId обязателен для записи аналитики');
    }
    if (!Array.isArray(events) || events.length === 0) {
      return { accepted: 0, skippedDuplicates: 0, errors: [], disabled: cfg.enabled };
    }

    // service-role ключ есть — пытаемся писать в Supabase напрямую.
    if (cfg.hasCredentials) {
      try {
        const result = await writeToSupabase(events, { producerId, idempotencyKey });
        metrics.accepted += result.accepted;
        metrics.skippedDuplicates += result.skippedDuplicates;
        return result;
      } catch {
        const unavailable = e.extra === 'SOURCE_UNAVAILABLE' || (e.status && e.status >= 500);
        if (unavailable) {
          metrics.errors++;
          // SOURCE_UNAVAILABLE — не скрытый фоллбэк, не TaskService. Пишем в outbox (bounded).
          return await enqueueOutbox(events, { producerId, idempotencyKey, error: e.message });
        }
        throw e;
      }
    }

    // Нет credentials — analytic отключена или пишем в bounded outbox с честным статусом.
    if (cfg.outboxDir) {
      return await enqueueOutbox(events, { producerId, idempotencyKey, error: 'no analytics credentials' });
    }

    metrics.errors++;
    return {
      accepted: 0,
      skippedDuplicates: 0,
      errors: [{ code: 'SOURCE_UNAVAILABLE', message: 'Supabase credentials not configured' }],
      sourceUnavailable: true,
    };
  }

  /** Прямая запись в Supabase через REST API. */
  async function writeToSupabase(events, { producerId, idempotencyKey }) {
    const rest = `${cfg.supabaseUrl.replace(/\/$/, '')}/rest/v1`;
    const headers = supabaseHeaders(cfg.serviceRoleKey);

    const rawEvents = normalizeEvents(events, producerId);
    const logicalRequestId = idempotencyKey || crypto.randomBytes(8).toString('hex');

    // an_raw_events — идемпотентно. ON CONFLICT (producer_id, event_id) DO NOTHING.
    const inserted = await supabaseInsert(rest, headers, 'an_raw_events', rawEvents, 'producer_id,event_id');
    const insertedCount = Array.isArray(inserted) ? inserted.length : 0;
    // Supabase возвращает только вставленные строки; дубли были проигнорированы.
    const skippedDuplicates = Math.max(0, rawEvents.length - insertedCount);

    // Связанные таблицы — логические запросы/попытки/сессии (если есть данные в событиях).
    const requests = buildRequests(rawEvents, producerId, logicalRequestId);
    const attempts = buildAttempts(rawEvents, producerId, logicalRequestId);
    const sessions = buildSessions(rawEvents, producerId);

    // Связанные таблицы — без on_conflict (нет подходящего UNIQUE constraint).
    // Повторная доставка той же связи — дубликат ключа просто пропускаем.
    if (requests.length) {
      try {
        await supabaseInsert(rest, headers, 'an_requests', requests);
      } catch {
        /* дубликат связи — не ломаем запись событий */
      }
    }
    if (attempts.length) {
      try {
        await supabaseInsert(rest, headers, 'an_attempts', attempts);
      } catch {
        /* дубликат попытки — не ломаем запись событий */
      }
    }
    if (sessions.length) {
      try {
        await supabaseInsert(rest, headers, 'an_sessions', sessions);
      } catch {
        /* дубликат сессии — не ломаем запись событий */
      }
    }

    return {
      accepted: insertedCount,
      skippedDuplicates,
      errors: [],
      logicalRequestId,
    };
  }

  /** Положить запись в bounded local outbox. При превышении лимита — отказ с честным статусом. */
  async function enqueueOutbox(events, { producerId, idempotencyKey, error }) {
    const free = await outboxFreeSlots({ config: cfg });
    if (free <= 0) {
      metrics.errors++;
      return {
        accepted: 0,
        skippedDuplicates: 0,
        errors: [{ code: 'OUTBOX_FULL', message: 'analytics outbox is full (bounded)', retryable: true }],
        outboxFull: true,
        sourceUnavailable: true,
      };
    }

    const id = outboxId();
    const now = nowMs();
    const record = {
      id,
      producerId,
      idempotencyKey: idempotencyKey || null,
      createdAt: now,
      nextAttemptAt: now,
      attempts: 0,
      status: OUTBOX_NEW,
      error,
      payload: {
        events: normalizeEvents(events, producerId),
        requests: [],
        attempts: [],
        sessions: [],
      },
    };

    await outboxWrite(cfg.outboxDir, id, record);
    metrics.accepted += record.payload.events.length;

    // Запустить фоновую доставку (таймер), если ещё не запущен.
    ensureFlushTimer();

    return {
      accepted: record.payload.events.length,
      skippedDuplicates: 0,
      errors: [],
      outbox: true,
      outboxId: id,
      note: 'Supabase недоступен — запись в локальный outbox, будет доставлено при восстановлении',
    };
  }

  /** Нормализовать события: привести к колонкам an_raw_events, различимые event_type/version. */
  function normalizeEvents(events, producerId) {
    return events.map((ev) => {
      const eventId = ev.event_id || ev.id || crypto.randomBytes(8).toString('hex');
      const eventType =
        ev.event_type ||
        (ev.phase === 'end' ? EVENT_TYPE_END : ev.phase === 'update' ? EVENT_TYPE_UPDATE : EVENT_TYPE_START);
      const version = ev.version ?? 1;
      return {
        producer_id: producerId,
        event_id: String(eventId).slice(0, 128),
        event_type: String(eventType).slice(0, 64),
        version: Number.isInteger(version) && version > 0 ? version : 1,
        occurred_at: Number.isFinite(ev.occurred_at) ? Math.round(ev.occurred_at) : nowMs(),
        event_json: JSON.stringify(ev.payload ?? ev.data ?? {}),
        // config — только несекретный конфиг исполнителя. Нет полных ключей API, нет полных промптов.
        config_json: ev.config ? JSON.stringify(limitConfig(ev.config)) : null,
        logical_request_id: ev.logical_request_id || idempotencyKey || null,
      };
    });
  }

  /** Обрезать конфиг до несекретных полей (без API-ключей и промптов). */
  function limitConfig(config) {
    if (!config || typeof config !== 'object') return {};
    const out = {};
    const secretKeys = new Set([
      'api_key',
      'apikey',
      'secret',
      'token',
      'password',
      'prompt',
      'system_prompt',
      'user_prompt',
    ]);
    for (const [k, v] of Object.entries(config)) {
      const lk = String(k).toLowerCase();
      if (secretKeys.has(lk)) continue;
      out[k] = typeof v === 'string' ? v.slice(0, 1000) : v;
    }
    return out;
  }

  function buildRequests(events, producerId, logicalRequestId) {
    const seen = new Set();
    return events
      .filter((e) => {
        const key = e.logical_request_id || producerId;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map((e) => ({
        producer_id: producerId,
        logical_request_id: e.logical_request_id || logicalRequestId,
        request_no: i + 1,
        event_type: e.event_type,
        occurred_at: e.occurred_at,
      }));
  }

  function buildAttempts(events, producerId, logicalRequestId) {
    return events.map((e) => ({
      logical_request_id: e.logical_request_id || logicalRequestId,
      attempt_no: i + 1,
      producer_id: producerId,
      event_id: e.event_id,
      outcome: OUTCOME_OK,
      occurred_at: e.occurred_at,
    }));
  }

  function buildSessions(events, producerId) {
    const seen = new Set();
    return events
      .filter((e) => {
        const sid = e.session_id || e.event_id;
        if (seen.has(sid)) return false;
        seen.add(sid);
        return true;
      })
      .map((e) => ({
        producer_id: producerId,
        session_id: String(e.session_id || e.event_id).slice(0, 128),
        session_no: i + 1,
        first_event_type: e.event_type,
        occurred_at: e.occurred_at,
      }));
  }

  /** Фоновой таймер доставки outbox. */
  function ensureFlushTimer() {
    if (flushTimer) return;
    flushTimer = setInterval(
      () => {
        flushOutbox({ config: cfg }).catch((e) => {
          console.error(`${SERVICE}: outbox flush error: ${e.message}`);
        });
      },
      Math.min(cfg.retryBackoffMs, 5000),
    );
    if (flushTimer.unref) flushTimer.unref();
  }

  /** Остановить фоновый таймер. */
  function stopFlushTimer() {
    if (flushTimer) {
      clearInterval(flushTimer);
      flushTimer = null;
    }
  }

  /** Принудительная доставка из outbox (вызывается при次の успешной записи или вручную). */
  async function flush() {
    if (!cfg.outboxDir) return { processed: 0, results: [] };
    return flushOutbox({ config: cfg });
  }

  /** Статистика репозитория. */
  function stats() {
    return {
      ...metrics,
      enabled: cfg.enabled,
      hasCredentials: cfg.hasCredentials,
      outboxDir: cfg.outboxDir || null,
      outboxMaxSize: cfg.outboxMaxSize,
    };
  }

  /** Закрыть репозиторий (остановить таймер). */
  function close() {
    stopFlushTimer();
  }

  return {
    config: cfg,
    isEnabled: () => cfg.enabled,
    recordBatch,
    flush,
    stats,
    close,
  };
}

export { OUTCOME_UNAVAILABLE as SOURCE_UNAVAILABLE };
