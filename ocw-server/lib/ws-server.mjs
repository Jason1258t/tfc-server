/**
 * WebSocket сервер OCW: приём исходящего WSS-потока событий от воркера.
 * HTTP upgrade handshake, кодирование/декодирование фреймов, приём событий,
 * дедупликация eventId, контроль seq, replay после reconnect, heartbeat,
 * bounded buffers, авторизация по worker ключу.
 *
 * Без npm-зависимостей — только node:http, node:https, node:crypto, node:fs.
 * Курсор хранит event-store вместе с данными, изменения состояния идут через gRPC.
 */

import { statisticsProtocol } from './statistics.mjs';
import { createHash } from 'node:crypto';
import { encodeFrame, createFrameDecoder, closeFrame, pingPongFrame, OPCODE, CLOSE_CODE } from './ws-frame.mjs';

// ---------------------------------------------------------------- константы протокола

const ALLOWED_EVENT_TYPES = new Set(['event', 'snapshot', 'heartbeat']);

// Business-команды, которые клиент (воркер) не должен присылать через WS поток:
// они идут через gRPC control канал, а не через события.
const BUSINESS_COMMANDS = new Set(['pause', 'cancel', 'retry', 'config']);

const DEFAULT_HEARTBEAT_MS = 30000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 90000;
const DEFAULT_MAX_MESSAGE_SIZE = 256 * 1024;

// Коды закрытия для политики/протокола (внутри диапазона приложения 4000-4999).
const WS_CLOSE = {
  POLICY_VIOLATION: 4001, // бизнес-команда / недопустимый тип события
  INVALID_ENVELOPE: 4002, // неверный формат конверта
  AUTH_REQUIRED: 4003,
  AUTH_FAILED: 4004,
  GAP_DETECTED: 4005,
  EPOCH_CHANGED: 4006,
  INTERNAL_ERROR: 4007,
};

// ---------------------------------------------------------------- утилиты

function sha1Base64(data) {
  return createHash('sha1').update(data).digest('base64');
}

function nowMs() {
  return Date.now();
}

/** Проверить, что объект — допустимый конверт события. Возвращает { ok, envelope|error }. */
function validateEnvelope(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: 'конверт не является объектом' };
  }
  const {
    schemaVersion,
    workerId,
    workerEpoch,
    streamId,
    seq,
    eventId,
    occurredAt,
    type,
    executor,
    task,
    attempt,
    stateVersion,
    commandId,
    operationId,
  } = obj;

  if (schemaVersion !== 1) {
    return { ok: false, error: 'schemaVersion должен быть 1' };
  }
  if (typeof workerId !== 'string' || !workerId || workerId.length > 256)
    return { ok: false, error: 'workerId обязателен' };
  if (!Number.isSafeInteger(workerEpoch) || workerEpoch < 0) {
    return { ok: false, error: 'workerEpoch должен быть целым >= 0' };
  }
  if (typeof streamId !== 'string' || !streamId || streamId.length > 256)
    return { ok: false, error: 'streamId обязателен' };
  if (!Number.isSafeInteger(seq) || seq < 1) return { ok: false, error: 'seq должен быть целым >= 1' };
  if (typeof eventId !== 'string' || !eventId || eventId.length > 256)
    return { ok: false, error: 'eventId обязателен' };
  if (!Number.isSafeInteger(occurredAt) || occurredAt <= 0) {
    return { ok: false, error: 'occurredAt должен быть unix ms > 0' };
  }
  if (!ALLOWED_EVENT_TYPES.has(type)) {
    return { ok: false, error: `тип события "${type}" недопустим` };
  }
  // Business-команды не принимаются через WS поток.
  if (type === 'event' && BUSINESS_COMMANDS.has(String(obj.operation ?? ''))) {
    return { ok: false, error: `бизнес-команда "${obj.operation}" не принимается через WS поток` };
  }
  // Если передан executor/task/attempt — должны быть строки (или отсутствовать).
  for (const field of ['executor', 'task', 'attempt', 'commandId', 'operationId']) {
    const v = obj[field];
    if (v !== undefined && v !== null && typeof v !== 'string') {
      return { ok: false, error: `поле "${field}" должно быть строкой` };
    }
  }
  if (
    stateVersion !== undefined &&
    stateVersion !== null &&
    (!Number.isSafeInteger(stateVersion) || stateVersion < 0)
  ) {
    return { ok: false, error: 'stateVersion должен быть целым >= 0' };
  }

  return {
    ok: true,
    envelope: {
      schemaVersion: 1,
      workerId,
      workerEpoch,
      streamId,
      seq,
      eventId,
      occurredAt,
      type,
      executor: executor ?? null,
      task: task ?? null,
      attempt: attempt ?? null,
      stateVersion: stateVersion ?? null,
      commandId: commandId ?? null,
      operationId: operationId ?? null,
      payload: obj.payload ?? null,
    },
  };
}

// ---------------------------------------------------------------- сессия WS

/**
 * Один клиент (воркер) — WSS соединение.
 * Хранит привязку соединения к потоку и таймеры heartbeat.
 */
class WsSession {
  constructor(socket, config, emitEvent) {
    this.socket = socket;
    this.config = config;
    this.emitEvent = emitEvent; // (envelope) => number

    this.id = `${config.wsHost ?? 'ws'}:${nowMs()}:${Math.random().toString(36).slice(2)}`;
    this.authorized = false;
    this.workerId = null;
    this.workerEpoch = null;
    this.streamId = null;

    // Heartbeat.
    this.heartbeatInterval = null;
    this.heartbeatTimeout = null;
    this.heartbeatMs = config.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.heartbeatTimeoutMs = config.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.lastPongAt = nowMs();

    this.closed = false;
    this._sendQueue = null;
    this._sendDraining = false;

    this._startHeartbeat();
  }

  // ---------------------------------------------------------------- авторизация

  /** Проверить токен из Sec-WebSocket-Protocol. */
  authorize(token) {
    if (!token) return false;
    const valid = this.config.workerKey && token === this.config.workerKey;
    if (valid) {
      this.authorized = true;
    }
    return valid;
  }

  // ---------------------------------------------------------------- отправка

  /** Отправить фрейм (text). Очередь с backpressure. */
  send(data) {
    const frame = encodeFrame(data, { opcode: OPCODE.TEXT, mask: false });
    return this._writeFrame(frame);
  }

  /** Отправить готовый фрейм (binary). */
  sendFrame(frame) {
    return this._writeFrame(frame);
  }

  /** Закрыть соединение с кодом и причиной. */
  close(code = CLOSE_CODE.NORMAL, reason = '') {
    if (this.closed) return;
    this.closed = true;
    this._stopHeartbeat();
    try {
      const frame = closeFrame({ code, reason, mask: false });
      if (this.socket.writable) this.socket.write(frame);
    } catch {
      // ignore
    }
    // Даём close-фрейму шанс уйти до разрыва TCP.
    setTimeout(() => {
      try {
        this.socket.destroy();
      } catch {
        // ignore
      }
    }, 50);
    this._releaseSend();
  }

  _writeFrame(frame) {
    if (this.closed || !this.socket.writable || this.socket.writableLength > 1024 * 1024) {
      this._releaseSend();
      return Promise.reject(new Error('соединение закрыто'));
    }
    const chunk = frame;
    return new Promise((resolve, _reject) => {
      const onDrain = () => {
        this.socket.removeListener('drain', onDrain);
        this._sendDraining = false;
        this._releaseSend();
        resolve();
      };
      this._sendDraining = true;
      this.socket.once('drain', onDrain);
      const ok = this.socket.write(chunk);
      if (!ok) {
        // ждём drain (backpressure)
        return;
      }
      this.socket.removeListener('drain', onDrain);
      this._releaseSend();
      resolve();
    });
  }

  _releaseSend() {
    this._sendDraining = false;
  }

  // ---------------------------------------------------------------- heartbeat

  _startHeartbeat() {
    this._stopHeartbeat();
    this.heartbeatInterval = setInterval(() => {
      if (this.closed) {
        this._stopHeartbeat();
        return;
      }
      const silentMs = nowMs() - this.lastPongAt;
      if (silentMs > this.heartbeatTimeoutMs) {
        // клиент не отвечает на ping — закрываем
        this.close(CLOSE_CODE.ABNORMAL_CLOSE, 'heartbeat timeout');
        return;
      }
      try {
        this.socket.write(pingPongFrame({ opcode: OPCODE.PING, payload: String(nowMs()), mask: false }));
      } catch {
        this.close(CLOSE_CODE.ABNORMAL_CLOSE, 'ping send failed');
      }
    }, this.heartbeatMs);
  }

  _stopHeartbeat() {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    if (this.heartbeatTimeout) {
      clearTimeout(this.heartbeatTimeout);
      this.heartbeatTimeout = null;
    }
  }

  /** Клиент ответил на ping. */
  notePong() {
    this.lastPongAt = nowMs();
  }
}

// ---------------------------------------------------------------- сервер

/**
 * Обработать один декодированный WS-фрейм сессии.
 * Возвращает false, если соединение было закрыто (прекратить обработку).
 */
function processOneFrame(session, socket, frame) {
  // Ошибка на уровне фрейма (RSV, размер и т.п.).
  if (frame._error) {
    session.close(frame._error.code ?? CLOSE_CODE.PROTOCOL_ERROR, frame._error.reason);
    return false;
  }

  // Ping/Pong/Close на уровне фрейма.
  if (frame.isPing) {
    try {
      socket.write(pingPongFrame({ opcode: OPCODE.PONG, payload: frame.payload, mask: false }));
    } catch {
      session.close(CLOSE_CODE.ABNORMAL_CLOSE, 'pong send failed');
    }
    session.notePong();
    return true;
  }
  if (frame.isPong) {
    session.notePong();
    return true;
  }
  if (frame.isClose) {
    const code = frame.closeCode ?? CLOSE_CODE.NORMAL;
    session.close(code, frame.closeReason);
    return false;
  }

  if (!frame.masked) {
    session.close(CLOSE_CODE.PROTOCOL_ERROR, 'masked frames required');
    return false;
  }
  // Только text сообщения содержат конверты событий.
  if (!frame.isText || !frame.fin) {
    session.close(CLOSE_CODE.UNSUPPORTED_DATA, 'ожидаются только text сообщения');
    return false;
  }

  const text = frame.payload.toString('utf8');

  processMessage(session, text);
  return true;
}

/**
 * Создать WSS/WS сервер поверх существующего HTTP(S) сервера.
 *
 * @param {object} opts
 * @param {http.Server|https.Server} opts.server — HTTP(S) сервер
 * @param {object} opts.config — конфиг OCW (с wsHost, wsPort, workerKey, ...)
 * @param {Function} opts.onConnect — выдаёт курсор и текущие подписки
 * @param {Function} opts.emitEvent — (envelope) => number, вызывается на каждое применимое событие
 * @returns {object} { close() }
 */
export function createWsServer({ server: httpServer, config, emitEvent = () => {}, onConnect, statistics, snapshot }) {
  const wssPath = '/ocw/events';

  const sessions = new Set();

  httpServer.on('upgrade', (req, socket, head) => {
    const secondary = Boolean(statistics && req.url === '/ocw/statistics');
    if (!secondary && req.url !== wssPath) {
      socket.destroy();
      return;
    }

    // --- Авторизация: токен в заголовке Sec-WebSocket-Protocol.
    const [protocol, token] = (req.headers['sec-websocket-protocol'] ?? '').split(',').map((x) => x.trim());
    if (protocol !== 'ocw' || !config.workerKey || token !== config.workerKey) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }

    const active = (s) => {
      if (s.secondary || s.closed || !s.authorized || !s.split || !s.snapshotId || s.workerEpoch < 1) return false;
      const saved = snapshot();
      return (
        saved?.statisticsProtocol === statisticsProtocol &&
        s.snapshotId === saved.eventId &&
        s.workerEpoch === saved.workerEpoch
      );
    };
    const control = secondary && [...sessions].find(active);
    if ((secondary && !control) || [...sessions].some((s) => !s.closed && s.secondary === secondary)) {
      socket.end('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n');
      return;
    }
    // --- Handshake.
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = sha1Base64(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11');

    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      'Sec-WebSocket-Protocol: ocw',
    ];
    // Разрешаем кросс-доменные WS подключения с сайта.
    const origin = req.headers.origin;
    if (origin) {
      headers.push(`Access-Control-Allow-Origin: ${origin}`);
    }
    socket.write(headers.join('\r\n') + '\r\n\r\n');

    const session = new WsSession(socket, config, emitEvent);
    session.authorize(token);

    session.secondary = secondary;
    sessions.add(session);
    if (secondary) {
      session.controlFrame = (f) => processOneFrame(session, socket, { ...f, payload: Buffer.from(f.payload) });
      try {
        const feed = statistics.attach(session, control, active);
        socket.on('data', feed);
        if (head.length) feed(head);
      } catch {
        session.close(WS_CLOSE.INTERNAL_ERROR, 'statistics unavailable');
      }
    } else {
      onConnect?.(socket, (type, payload) =>
        session
          .send(
            JSON.stringify({
              type,
              payload: type === 'hello' && statistics ? { ...payload, statisticsProtocol } : payload,
            }),
          )
          .catch(() => session.close()),
      );
      const decoder = createFrameDecoder();

      // head — уже прикупленные HTTP-парсером байты после заголовков.
      if (head && head.length > 0) {
        for (const f of decoder.feed(head)) {
          if (!processOneFrame(session, socket, f)) return;
        }
      }

      socket.on('data', (chunk) => {
        if (session.closed) return;
        if (decoder.remainder().length + chunk.length > (config.maxMessageSize ?? DEFAULT_MAX_MESSAGE_SIZE) + 65536)
          return session.close(CLOSE_CODE.MESSAGE_TOO_BIG, 'frame too large');
        const frames = decoder.feed(chunk);
        for (const f of frames) {
          if (!processOneFrame(session, socket, f)) return;
        }
      });
    }
    socket.on('end', () => {
      session.close(CLOSE_CODE.GOING_AWAY, 'client end');
      sessions.delete(session);
    });

    socket.on('error', () => {
      session.close(CLOSE_CODE.ABNORMAL_CLOSE, 'socket error');
      sessions.delete(session);
    });

    socket.on('close', () => {
      session.close();
      sessions.delete(session);
    });
  });

  return {
    /** Закрыть все WS соединения и сервер. */
    close() {
      for (const s of sessions) s.close(CLOSE_CODE.GOING_AWAY, 'server shutdown');
      sessions.clear();
    },
    /** После обрыва требуется снимок из актуального соединения. */
    hasSnapshot(snapshot) {
      return (
        !!snapshot?.eventId &&
        [...sessions].some(
          (s) =>
            !s.closed && s.authorized && s.workerEpoch === snapshot.workerEpoch && s.snapshotId === snapshot.eventId,
        )
      );
    },
    sessionCount() {
      return sessions.size;
    },
  };
}

/** Обработать одно text-сообщение (конверт события). */
function processMessage(session, text) {
  if (session.closed) return;

  // Лимит размера сообщения.
  if (Buffer.byteLength(text, 'utf8') > (session.config.maxMessageSize ?? DEFAULT_MAX_MESSAGE_SIZE)) {
    session.close(CLOSE_CODE.MESSAGE_TOO_BIG, 'сообщение слишком большое');
    return;
  }

  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    session.close(WS_CLOSE.INVALID_ENVELOPE, 'тело сообщения не является JSON');
    return;
  }

  const check = validateEnvelope(obj);
  if (!check.ok) {
    // Бизнес-команды — отклоняем с кодом политики.
    if (check.error && check.error.includes('бизнес-команда')) {
      session.close(WS_CLOSE.POLICY_VIOLATION, check.error);
      return;
    }
    session.close(WS_CLOSE.INVALID_ENVELOPE, check.error);
    return;
  }

  const env = check.envelope;

  if (!session.authorized) return session.close(WS_CLOSE.AUTH_FAILED, 'key required');
  if (session.workerId && env.workerId !== session.workerId)
    return session.close(WS_CLOSE.EPOCH_CHANGED, 'unexpected worker');
  if (env.type === 'heartbeat') return session.notePong();
  if (!['snapshot', 'event'].includes(env.type)) return session.close(WS_CLOSE.POLICY_VIOLATION, 'unsupported event');
  if (session.streamId && (session.workerEpoch !== env.workerEpoch || session.streamId !== env.streamId))
    return session.close(WS_CLOSE.EPOCH_CHANGED, 'unexpected stream');
  session.workerId = env.workerId;
  session.workerEpoch = env.workerEpoch;
  session.streamId = env.streamId;
  try {
    // Только после синхронного commit. Повтор получает уже сохранённую позицию.
    const committed = session.emitEvent(env);
    if (committed?.then) throw new Error('Синхронный commit обязателен');
    if (env.type === 'snapshot') {
      session.snapshotId = env.eventId;
      session.split = env.payload?.statisticsProtocol === statisticsProtocol;
    }
    const seq = Number.isSafeInteger(committed) ? committed : env.seq;
    session.send(JSON.stringify({ type: 'ack', seq })).catch(() => session.close());
  } catch (e) {
    console.error('Ошибка записи события OCW', e.message);
    session.close(WS_CLOSE.INTERNAL_ERROR, 'event failed');
  }
}

export { WS_CLOSE, OPCODE, CLOSE_CODE, ALLOWED_EVENT_TYPES };
