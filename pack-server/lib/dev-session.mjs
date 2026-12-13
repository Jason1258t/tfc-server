/**
 * Сообщения сессии OpenCode Worker (dev #491): канал «воркер — сервер сборки — сайт» по запросу. У воркера нет
 * входящего адреса, поэтому соединение держит он: вниз — SSE (GET /dev/worker/stream: кто смотрит задачу, запросы
 * «отдай лог»), вверх — POST /dev/worker/session (пачки событий транскрипта, ответы, итог попытки). Сайт читает своим
 * SSE (GET /dev/session?task=…). Живой транскрипт — кольцо последних событий на задачу в памяти процесса, пока задачу
 * смотрят; итоговый — строка в dev.db (заливает воркер, когда попытка закончилась), читается без воркера. Воркеру
 * сервер не доверяет: форму и размеры событий режет сам.
 */
import { randomBytes } from 'node:crypto';
import { HttpError } from './util.mjs';

const SCHEMA = `create table if not exists worker_sessions (
  dev_id integer not null references tasks(id) on delete cascade,
  attempt text not null,
  number integer not null,
  started_at integer not null,
  finished_at integer not null,
  outcome text not null,
  events integer not null,
  bytes integer not null,
  truncated integer not null default 0,
  data text not null,
  usage text not null default '[]',
  uploaded_at integer not null,
  primary key (dev_id, attempt)
);`;

const LIMITS = {
  /** тело POST воркера: пачка живого транскрипта, итог или ответ с журналом (экранирование JSON удваивает) */
  body: 2 * 1024 * 1024,
  /** итоговый транскрипт (воркер режет сам, сервер — на всякий случай) */
  final: 1024 * 1024,
  /** ответ «отдай лог»: текст — как API воркера (256 КиБ) */
  log: 256 * 1024,
  eventText: 64 * 1024,
  eventTitle: 300,
  /** живой хвост на задачу: кольцо последних событий */
  tailEvents: 400,
  tailBytes: 512 * 1024,
  watchersPerTask: 8,
  siteStreams: 64,
  /** медленный клиент: столько можно накопить в его сокете, дальше он отключается и переподключается сам */
  buffered: 1024 * 1024,
  requestTtlMs: 60_000,
  keepaliveMs: 20_000,
  /** после ухода последнего зрителя кольцо ещё живёт, пока воркер держит подписку (дебаунс ~30 с) */
  graceMs: 90_000,
  sessionsPerTask: 50,
};
const OUTCOMES = new Set(['completed', 'failed', 'cancelled', 'timeout', 'idle', 'memory', 'start-failure']);
const HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-store',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};
const bad = (msg) => new HttpError(400, msg);
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);
const int = (v) => (Number.isInteger(v) && v > 0 ? v : undefined);

/** Секреты убирает воркер (runner — по своему списку); здесь только явные виды ключей — третья подстраховка */
const mask = (text) => text.replace(/(?:nvapi-|gh[pousr]_)[A-Za-z0-9_-]+/g, '[скрыто]');
/** Событие транскрипта от воркера: известный вид, известные поля, строки — короче; чужое — null */
function cleanEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = { k: raw.k, t: Number.isFinite(raw.t) ? Math.round(raw.t) : null };
  const text = (value, limit) => {
    if (typeof value !== 'string') return undefined;
    const masked = mask(value);
    if (Buffer.byteLength(masked) <= limit) return masked;
    out.truncated = true;
    return Buffer.from(masked)
      .subarray(0, limit)
      .toString('utf8')
      .replace(/\uFFFD$/, '');
  };
  if (raw.v === 2 && typeof raw.id === 'string') {
    out.v = 2;
    out.id = str(raw.id, 240);
    out.status = str(raw.status, 24);
    if (raw.truncated) out.truncated = true;
  }
  if (raw.v === 2)
    for (const [field, limit] of [
      ['sessionID', 128],
      ['parentID', 128],
      ['agent', 120],
      ['model', 240],
      ['tierNotice', 1200],
    ]) {
      const value = text(raw[field], limit);
      if (value !== undefined) out[field] = value;
    }
  if (['text', 'reasoning', 'error'].includes(raw.k)) {
    out.text = text(raw.text, LIMITS.eventText);
    if (out.text === undefined) return null;
  } else if (raw.k === 'tool') {
    out.name = mask(str(raw.name, 60) ?? '?');
    out.title = text(raw.title, LIMITS.eventTitle) ?? '';
    out.status = str(raw.status, 24) ?? '';
    for (const [field, limit] of [
      ['input', 32768],
      ['output', 98304],
      ['error', 8192],
    ]) {
      const value = text(raw[field], limit);
      if (value !== undefined) out[field] = value;
    }
  } else if (raw.k === 'activity') {
    if (
      raw.v !== 2 ||
      !['starting', 'generating', 'reasoning', 'tool', 'idle', 'reconnecting', 'error'].includes(raw.status)
    )
      return null;
  } else if (raw.k === 'session') {
    if (raw.v !== 2) return null;
    out.title = text(raw.title, 300) ?? 'Сессия OpenCode';
  } else if (raw.k === 'step') {
    out.title = text(raw.title, 300) ?? '';
    if (Number.isFinite(raw.tokens) && raw.tokens >= 0) out.tokens = raw.tokens;
  } else if (raw.k === 'end') out.outcome = str(raw.outcome, 20) ?? '';
  else return null;
  return out;
}
const size = (e) => Buffer.byteLength(JSON.stringify(e)) + 1;

/** Итог по сессиям дерева одной попытки: валидируем массив записей, чужое — отбрасываем */
const NUM_CAT = ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite'];
function cleanUsage(raw) {
  if (!Array.isArray(raw)) return '[]';
  const out = [];
  for (const row of raw) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const tokens = {};
    let ok = false;
    for (const cat of NUM_CAT) {
      const v = row.tokens?.[cat];
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        tokens[cat] = Math.round(v);
        ok = true;
      }
    }
    const steps = Number.isInteger(row.steps) && row.steps >= 0 ? row.steps : 0;
    if (!ok && steps === 0) continue;
    out.push({
      role: typeof row.role === 'string' ? row.role.slice(0, 40) : '',
      title: typeof row.title === 'string' ? row.title.slice(0, 200) : '',
      model: typeof row.model === 'string' ? row.model.slice(0, 200) : null,
      status: typeof row.status === 'string' ? row.status.slice(0, 24) : null,
      startedAt: Number.isFinite(row.startedAt) ? Math.round(row.startedAt) : null,
      finishedAt: Number.isFinite(row.finishedAt) ? Math.round(row.finishedAt) : null,
      tokens,
      steps,
    });
  }
  return JSON.stringify(out);
}

/** v2 передаёт полные снимки блока; старые события без id остаются отдельными строками. */
function compact(events) {
  const result = [];
  const positions = new Map();
  for (const event of events) {
    const key = event.v === 2 ? event.id : undefined;
    if (key && positions.has(key)) result[positions.get(key)] = event;
    else {
      if (key) positions.set(key, result.length);
      result.push(event);
    }
  }
  return result.sort((a, b) => (a.t ?? 0) - (b.t ?? 0));
}

/** Хвост транскрипта в пределах размера: первые строки уходят, сколько их было — в truncated */
function tail(lines, maxBytes) {
  let bytes = 0;
  let start = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    const next = Buffer.byteLength(lines[i]) + 1;
    if (bytes + next > maxBytes) break;
    bytes += next;
    start = i;
  }
  return { lines: lines.slice(start), bytes, truncated: start };
}

const view = (r) => ({ id: r.id, kind: r.kind, devId: r.devId, expiresAt: r.expiresAt });
const liveView = (e) => ({ attempt: e.attempt, gen: e.gen, cut: e.cut, events: e.events });
/** Уже открытая старая вкладка получает обычные строки и полный snapshot вместо дельт v2. */
function legacyEvents(events) {
  return events.flatMap((e) => {
    if (e.k === 'activity' || e.k === 'step') return [];
    if (e.k === 'session')
      return [
        {
          k: 'text',
          t: e.t,
          text: [e.parentID ? 'Исполнитель' : 'Ведущий', e.agent, e.model, e.title, e.tierNotice]
            .filter(Boolean)
            .join(' · '),
        },
      ];
    if (e.k === 'reasoning') return [{ k: 'text', t: e.t, text: `Рассуждения: ${e.text ?? ''}` }];
    if (e.k === 'tool')
      return [
        { k: 'tool', t: e.t, name: e.name, title: e.title, status: e.status },
        ...[
          ['input', 'Вход'],
          ['output', 'Вывод'],
          ['error', 'Ошибка'],
        ].flatMap(([field, label]) =>
          e[field]
            ? [{ k: field === 'error' ? 'error' : 'text', t: e.t, text: `${label} ${e.name}:\n${e[field]}` }]
            : [],
        ),
      ];
    return [
      {
        k: e.k,
        t: e.t,
        ...(e.text !== undefined ? { text: e.text } : {}),
        ...(e.outcome !== undefined ? { outcome: e.outcome } : {}),
      },
    ];
  });
}
const sessionView = (r) => {
  let usage = null;
  try {
    usage = JSON.parse(r.usage ?? '[]');
    if (!Array.isArray(usage) || !usage.length) usage = null;
  } catch {
    usage = null;
  }
  return {
    attempt: r.attempt,
    number: r.number,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    outcome: r.outcome,
    events: r.events,
    truncated: r.truncated,
    usage,
  };
};
function json(res, body) {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

export function openSessionChannel(db, { getTask }) {
  db.exec(SCHEMA);
  // Итог по сессиям попытки (добавлено в задаче #686): массивusage[] от воркера, JSON-строка
  const cols = db
    .prepare('pragma table_info(worker_sessions)')
    .all()
    .map((c) => c.name);
  if (!cols.includes('usage')) db.exec("alter table worker_sessions add column usage text not null default '[]'");
  const q = {
    list: db.prepare(
      `select attempt, number, started_at, finished_at, outcome, events, truncated, usage
       from worker_sessions where dev_id = ? order by finished_at desc limit ${LIMITS.sessionsPerTask}`,
    ),
    get: db.prepare('select * from worker_sessions where dev_id = ? and attempt = ?'),
    put: db.prepare(
      `insert into worker_sessions (dev_id, attempt, number, started_at, finished_at, outcome, events, bytes,
         truncated, data, usage, uploaded_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(dev_id, attempt) do update set number = excluded.number, started_at = excluded.started_at,
         finished_at = excluded.finished_at, outcome = excluded.outcome, events = excluded.events,
         bytes = excluded.bytes, truncated = excluded.truncated, data = excluded.data, usage = excluded.usage,
         uploaded_at = excluded.uploaded_at`,
    ),
  };
  /** Соединения воркера (обычно одно) и зрителей сайта: задача → ответы SSE */
  const workers = new Set();
  const watchers = new Map();
  const formats = new WeakMap();
  /** Задачи, на которые воркеру сказано «смотрят» */
  const watched = new Set();
  /** Живой хвост: задача → { attempt, gen, events, bytes, cut, until }; gen растёт, когда хвост начат заново */
  const live = new Map();
  /** Запросы к воркеру: по id и по задаче (один незакрытый на задачу) */
  const requests = new Map();
  const byTask = new Map();

  function write(res, chunk) {
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength > LIMITS.buffered) return res.destroy();
    res.write(chunk);
  }
  const send = (res, event, data) => write(res, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const tellWorkers = (event, data) => {
    for (const res of workers) send(res, event, data);
  };
  const tellWatchers = (devId, event, data) => {
    for (const res of watchers.get(devId) ?? []) {
      if (['live', 'connection'].includes(event) && !formats.get(res)) {
        const entry = live.get(devId);
        send(res, 'snapshot', {
          devId,
          online: workers.size > 0,
          live: entry?.attempt ? { ...liveView(entry), events: legacyEvents(entry.events) } : null,
          request: byTask.has(devId) ? view(byTask.get(devId)) : null,
        });
      } else send(res, event, data);
    }
  };

  /** Подписку задачи приводим к тому, смотрят ли её, и говорим воркеру */
  function syncWatch(devId) {
    const on = (watchers.get(devId)?.size ?? 0) > 0;
    if (on) {
      if (!live.has(devId)) live.set(devId, { attempt: null, gen: 0, events: [], bytes: 0, cut: 0, until: 0 });
      live.get(devId).until = 0;
    } else if (live.has(devId)) live.get(devId).until = Date.now() + LIMITS.graceMs;
    if (on === watched.has(devId)) return;
    if (on) watched.add(devId);
    else watched.delete(devId);
    tellWorkers('watch', { devId, on });
  }

  const keepalive = setInterval(() => {
    for (const res of workers) write(res, ': ping\n\n');
    for (const set of watchers.values()) for (const res of set) write(res, ': ping\n\n');
    const now = Date.now();
    for (const [devId, e] of live) if (!watched.has(devId) && e.until < now) live.delete(devId);
  }, LIMITS.keepaliveMs);
  keepalive.unref();

  function closeRequest(r, event, data) {
    if (!requests.delete(r.id)) return;
    byTask.delete(r.devId);
    clearTimeout(r.timer);
    tellWatchers(r.devId, event, { id: r.id, ...data });
  }

  /** GET /dev/worker/stream — команды воркеру: снимок подписок и незакрытых запросов, дальше события */
  function workerStream(res) {
    res.writeHead(200, HEADERS);
    send(res, 'hello', { watch: [...watched], requests: [...requests.values()].map(view) });
    const wasOnline = workers.size > 0;
    workers.add(res);
    if (!wasOnline) for (const devId of watchers.keys()) tellWatchers(devId, 'connection', { online: true });
    res.on('close', () => {
      workers.delete(res);
      if (workers.size === 0) for (const devId of watchers.keys()) tellWatchers(devId, 'connection', { online: false });
    });
  }

  /** Итог попытки от воркера: транскрипт (хвост) — завершённые сессии читаются без воркера */
  function storeFinal(b, who) {
    const devId = int(b.devId);
    const number = int(b.number);
    if (!devId || !number) throw bad('Нужны devId и number — номер задачи и номер попытки');
    if (typeof b.queueId !== 'string' || !/^[\w-]{1,64}$/.test(b.queueId)) throw bad('queueId — запись очереди');
    if (!OUTCOMES.has(b.outcome)) throw bad(`outcome — одно из: ${[...OUTCOMES].join(', ')}`);
    getTask(devId);
    const finishedAt = Number.isFinite(b.finishedAt) ? Math.round(b.finishedAt) : Date.now();
    const events = compact((Array.isArray(b.events) ? b.events : []).map(cleanEvent).filter(Boolean));
    const cut = tail(
      events.map((e) => JSON.stringify(e)),
      LIMITS.final,
    );
    const usage = cleanUsage(b.usage);
    q.put.run(
      devId,
      `${b.queueId}#${number}`,
      number,
      Number.isFinite(b.startedAt) ? Math.round(b.startedAt) : finishedAt,
      finishedAt,
      b.outcome,
      cut.lines.length,
      cut.bytes,
      cut.truncated + (int(b.dropped) ?? 0),
      cut.lines.join('\n'),
      usage,
      Date.now(),
    );
    console.log(`+ сессия dev #${devId} попытка ${number}: ${b.outcome}, ${cut.lines.length} событий — ${who.name}`);
    return { ok: true, truncated: cut.truncated > 0 };
  }

  /** Пачка живого транскрипта. Пока кольцо задачи живо (смотрят или отписка ещё не отработана), события принимает */
  function appendLive(b) {
    const devId = int(b.devId);
    const attempt = int(b.attempt);
    if (!devId || !attempt) throw bad('Нужны devId и attempt — задача и номер попытки');
    const entry = live.get(devId);
    if (!entry) return { ok: true };
    const events = compact((Array.isArray(b.events) ? b.events : []).map(cleanEvent).filter(Boolean));
    const reset = b.reset === true || entry.attempt !== attempt;
    if (reset) {
      entry.events = [];
      entry.gen++;
      entry.attempt = attempt;
      entry.bytes = 0;
      entry.cut = Number.isSafeInteger(b.dropped) && b.dropped >= 0 ? b.dropped : 0;
    }
    for (const e of events) {
      const at = e.v === 2 && e.id ? entry.events.findIndex((old) => old.v === 2 && old.id === e.id) : -1;
      if (at >= 0) {
        entry.bytes -= size(entry.events[at]);
        entry.events[at] = e;
      } else entry.events.push(e);
      entry.bytes += size(e);
      entry.events.sort((a, b) => (a.t ?? 0) - (b.t ?? 0));
      // Кольцо: старейшие уходят, зритель узнаёт, сколько их было до него
      while (entry.events.length > LIMITS.tailEvents || entry.bytes > LIMITS.tailBytes) {
        entry.bytes -= size(entry.events.shift());
        entry.cut++;
      }
    }
    entry.events.sort((a, b) => (a.t ?? 0) - (b.t ?? 0));
    if (events.length) tellWatchers(devId, 'live', { devId, attempt, gen: entry.gen, reset, cut: entry.cut, events });
    return { ok: true };
  }

  /** POST /dev/worker/session — всё, что воркер шлёт наверх */
  function workerPost(b, who) {
    let out = { ok: true };
    if (typeof b.id === 'string') {
      // Ответ на запрос: текст — успех, иначе ошибка. Истёкший запрос (ответа уже никто не ждёт) — просто забываем
      const r = requests.get(b.id);
      const text = str(b.text, LIMITS.log);
      if (r)
        closeRequest(
          r,
          text !== undefined ? 'log' : 'log-error',
          text !== undefined ? { text: mask(text) } : { error: str(b.error, 300) ?? 'Воркер не ответил' },
        );
    } else if (b.final === true) out = storeFinal(b, who);
    else if (Array.isArray(b.events)) out = appendLive(b);
    else throw bad('Нужны events (пачка транскрипта), final (итог попытки) или id (ответ на запрос)');
    // Что сейчас смотрят — видно каждой стороне канала после каждой пачки
    return { ...out, watching: [...watched] };
  }

  /** POST /dev/session/log — последние 256 КиБ журнала попытки спрашивает у воркера; ответ придёт в трансляцию */
  function requestLog(devId) {
    getTask(devId);
    const existing = byTask.get(devId);
    if (existing) return view(existing);
    const r = {
      id: randomBytes(8).toString('hex'),
      kind: 'log',
      devId,
      expiresAt: Date.now() + LIMITS.requestTtlMs,
      timer: setTimeout(
        () => closeRequest(r, 'log-error', { error: 'Воркер не ответил за минуту: он вне канала или занят' }),
        LIMITS.requestTtlMs,
      ),
    };
    r.timer.unref();
    requests.set(r.id, r);
    byTask.set(devId, r);
    tellWorkers('request', { id: r.id, kind: 'log', devId });
    tellWatchers(devId, 'request', view(r));
    return view(r);
  }

  /** GET /dev/session?task=… — трансляция задачи сайту */
  function siteStream(res, devId, v2) {
    formats.set(res, v2);
    getTask(devId);
    if ([...watchers.values()].reduce((sum, set) => sum + set.size, 0) >= LIMITS.siteStreams)
      throw new HttpError(429, 'Слишком много открытых трансляций — закройте лишние карточки и попробуйте снова');
    let set = watchers.get(devId);
    if (set && set.size >= LIMITS.watchersPerTask) throw new HttpError(429, 'Эту задачу сейчас смотрят слишком многие');
    if (!set) watchers.set(devId, (set = new Set()));
    const entry = live.get(devId);
    res.writeHead(200, HEADERS);
    send(res, 'snapshot', {
      devId,
      online: workers.size > 0,
      live: entry?.attempt ? { ...liveView(entry), events: v2 ? entry.events : legacyEvents(entry.events) } : null,
      request: byTask.has(devId) ? view(byTask.get(devId)) : null,
    });
    set.add(res);
    res.on('close', () => {
      set.delete(res);
      if (!set.size) watchers.delete(devId);
      syncWatch(devId);
    });
    syncWatch(devId);
  }

  /**
   * Маршруты канала под /dev (авторизация и CORS — в server.mjs). Возвращает true, если ответ отправлен.
   * who — { name, role, via }: адреса воркера — только ключ роли admin/worker.
   */
  async function route(req, res, [name, id, sub], params, who, readBody) {
    if (name === 'worker' && id) {
      // Канал сессий (/dev/worker/stream, /dev/worker/session) обрабатывается здесь.
      // Пауза/возобновление, техстатус и обновление CLI идут в dev.route (достаточно валидного ключа).
      if (!['stream', 'session'].includes(id)) return false;
      if (who.via !== 'key' || (who.role !== 'admin' && who.role !== 'worker'))
        throw new HttpError(
          403,
          'Адреса воркера — ключом администратора или исполнителя (admin/worker), не входом сайта',
        );
      if (sub) throw new HttpError(404, 'Нет такого адреса');
      if (id === 'stream' && req.method === 'GET') return (workerStream(res), true);
      if (id === 'session' && req.method === 'POST') {
        if (Number(req.headers['content-length']) > LIMITS.body) throw new HttpError(413, 'Слишком большая пачка');
        return (json(res, await workerPost((await readBody()) ?? {}, who)), true);
      }
      throw new HttpError(405, 'Метод не поддерживается');
    }
    if (name === 'session' && id === 'log' && !sub && req.method === 'POST') {
      const task = int((await readBody())?.task);
      if (!task) throw bad('task — номер задачи');
      return (json(res, { request: requestLog(task) }), true);
    }
    if (name === 'session' && !id && req.method === 'GET') {
      const task = int(Number(params.get('task')));
      if (!task) throw bad('Нужен task — номер задачи');
      return (siteStream(res, task, params.get('v') === '2'), true);
    }
    if (name === 'sessions' && id && req.method === 'GET') {
      getTask(Number(id));
      if (!sub) return (json(res, { sessions: q.list.all(Number(id)).map(sessionView) }), true);
      const r = q.get.get(Number(id), sub);
      if (!r) throw new HttpError(404, 'Нет такой сессии');
      return (
        json(res, {
          session: {
            ...sessionView(r),
            events:
              params.get('v') === '2'
                ? r.data.split('\n').map((l) => JSON.parse(l))
                : legacyEvents(r.data.split('\n').map((l) => JSON.parse(l))),
          },
        }),
        true
      );
    }
    return false;
  }

  return {
    route,
    /** Смотрят ли задачу (зрители сайта) и в канале ли воркер — для проверок */
    watchers: (devId) => watchers.get(devId)?.size ?? 0,
    online: () => workers.size > 0,
    close() {
      clearInterval(keepalive);
      for (const r of requests.values()) clearTimeout(r.timer);
      requests.clear();
      byTask.clear();
      for (const res of workers) res.end();
      for (const set of watchers.values()) for (const res of set) res.end();
      workers.clear();
      watchers.clear();
    },
  };
}
