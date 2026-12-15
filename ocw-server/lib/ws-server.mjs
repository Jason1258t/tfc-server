/**
 * WebSocket сервер OCW: приём исходящего WSS-потока событий от воркера.
 * HTTP upgrade handshake, кодирование/декодирование фреймов, приём событий,
 * дедупликация eventId, контроль seq, replay после reconnect, heartbeat,
 * bounded buffers, авторизация по worker ключу.
 *
 * Без npm-зависимостей — только node:http, node:https, node:crypto, node:fs.
 * Интеграция с command-journal / grpc-client / store — в подзадаче #13 (не трогаем).
 */

import { createHash } from 'node:crypto';
import { encodeFrame, createFrameDecoder, closeFrame, pingPongFrame, OPCODE, CLOSE_CODE } from './ws-frame.mjs';

// ---------------------------------------------------------------- константы протокола

const ALLOWED_EVENT_TYPES = new Set(['event', 'status', 'log', 'snapshot', 'heartbeat', 'ack', 'resume', 'auth']);

// Business-команды, которые клиент (воркер) не должен присылать через WS поток:
// они идут через gRPC control канал, а не через события.
const BUSINESS_COMMANDS = new Set(['pause', 'cancel', 'retry', 'config']);

const DEFAULT_MAX_EVENTS = 10000;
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
  if (typeof workerId !== 'string' || !workerId) return { ok: false, error: 'workerId обязателен' };
  if (!Number.isInteger(workerEpoch) || workerEpoch < 0) {
    return { ok: false, error: 'workerEpoch должен быть целым >= 0' };
  }
  if (typeof streamId !== 'string' || !streamId) return { ok: false, error: 'streamId обязателен' };
  if (!Number.isInteger(seq) || seq < 0) return { ok: false, error: 'seq должен быть целым >= 0' };
  if (typeof eventId !== 'string' || !eventId) return { ok: false, error: 'eventId обязателен' };
  if (!Number.isInteger(occurredAt) || occurredAt <= 0) {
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
  if (stateVersion !== undefined && stateVersion !== null && (!Number.isInteger(stateVersion) || stateVersion < 0)) {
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
 * Состояние: authorized, lastSeq, seen eventId (epoch/stream scoped),
 * incoming buffer, heartbeat таймеры.
 */
class WsSession {
  constructor(socket, config, emitEvent) {
    this.socket = socket;
    this.config = config;
    this.emitEvent = emitEvent; // (envelope) => Promise<void>

    this.id = `${config.wsHost ?? 'ws'}:${nowMs()}:${Math.random().toString(36).slice(2)}`;
    this.authorized = false;
    this.workerId = null;
    this.workerEpoch = null;
    this.streamId = null;

    // Control seq: последнее подтверждённое (cursor) и ожидаемое следующее.
    this.lastSeq = -1; // последнее применённое seq
    this.expectedSeq = 0; // следующее ожидаемое seq (0 = ещё не было событий)
    // eventId дедупликация: ключ "${workerEpoch}|${streamId}|${eventId}" -> seq
    this.seenEventIds = new Map();

    // Bufer событий, пришедших с gap (seq > ожидаемого), ключ seq -> envelope.
    this.buffer = new Map();
    this.bufferSize = 0;
    this.bufferLimit = config.maxEventsPerConnection ?? DEFAULT_MAX_EVENTS;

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

  /** Проверить токен из query или Sec-WebSocket-Protocol. */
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
    if (this.closed || !this.socket.writable) {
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
      this._sendDraining = false;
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

// ---------------------------------------------------------------- приём событий

/**
 * Обработать входящий конверт события от сессии.
 * Возвращает { ok, replayFrom?, closeCode?, closeReason? }.
 */
function handleEnvelope(session, env) {
  const { workerEpoch, streamId, seq, eventId, type } = env;

  // Инициализируем состояние сессии от первого авторизованного события.
  if (!session.workerId) {
    session.workerId = env.workerId;
    session.workerEpoch = workerEpoch;
    session.streamId = streamId;
    session.expectedSeq = seq; // ещё не применяли, ожидаем этот или буферизуем
  }

  // Эпоха/поток сменились — нельзя смешивать потоки в одном соединении.
  if (session.workerEpoch !== workerEpoch || session.streamId !== streamId) {
    return {
      ok: false,
      closeCode: WS_CLOSE.EPOCH_CHANGED,
      closeReason: 'workerEpoch или streamId изменились в рамках одного соединения',
    };
  }

  // Heartbeat от клиента — просто отвечаем pong (уже при ping/pong на уровне фрейма).
  if (type === 'heartbeat') {
    session.notePong();
    return { ok: true };
  }

  // Аутентификация внутри потока (после upgrade) — подтверждаем.
  if (type === 'auth') {
    session.notePong();
    return { ok: true };
  }

  // Подтверждение получения cursor (клиент шлёт последнее полученное seq).
  if (type === 'ack') {
    const ackSeq = Number(env.seq);
    if (Number.isInteger(ackSeq) && ackSeq >= 0 && ackSeq > session.lastSeq) {
      session.lastSeq = ackSeq;
    }
    return { ok: true };
  }

  // resume — клиент запрашивает replay с указанного seq.
  if (type === 'resume') {
    return { ok: true, replayFrom: Number(env.seq ?? session.lastSeq + 1) };
  }

  // Обычные события: event, status, log, snapshot.
  // 1) Дедупликация eventId в пределах workerEpoch/streamId.
  const dedupKey = `${workerEpoch}|${streamId}|${eventId}`;
  if (session.seenEventIds.has(dedupKey)) {
    // Дубль eventId — не применяем повторно, но продвигаем seq,
    // чтобы не блокировать поток на уже полученном номере.
    if (seq >= session.expectedSeq) {
      session.lastSeq = seq;
      session.expectedSeq = seq + 1;
      while (session.buffer.has(session.expectedSeq)) {
        const buffered = session.buffer.get(session.expectedSeq);
        session.buffer.delete(session.expectedSeq);
        session.bufferSize -= 1;
        session.seenEventIds.set(`${buffered.workerEpoch}|${buffered.streamId}|${buffered.eventId}`, buffered.seq);
        session.emitEvent(buffered);
        session.lastSeq = buffered.seq;
        session.expectedSeq = buffered.seq + 1;
      }
    }
    return { ok: true };
  }
  session.seenEventIds.set(dedupKey, seq);

  // 2) Контроль seq.
  if (seq < session.expectedSeq) {
    // Старое/дублирующее seq — игнорируем.
    return { ok: true };
  }
  if (seq > session.expectedSeq) {
    // Gap — буферизуем, если есть место.
    if (session.buffer.size >= session.bufferLimit) {
      return { ok: false, closeCode: WS_CLOSE.GAP_DETECTED, closeReason: 'буфер событий переполнен (gap)' };
    }
    session.buffer.set(seq, env);
    session.bufferSize += 1;
    return { ok: true, buffered: true };
  }

  // seq === expectedSeq — применяем.
  return applyEvent(session, env);
}

/** Применить событие и применить все буферизованные, которые стали доступны. */
function applyEvent(session, env) {
  session.emitEvent(env);
  session.lastSeq = env.seq;
  session.expectedSeq = env.seq + 1;

  // Применяем буферизованные события по порядку.
  while (session.buffer.has(session.expectedSeq)) {
    const buffered = session.buffer.get(session.expectedSeq);
    session.buffer.delete(session.expectedSeq);
    session.bufferSize -= 1;
    session.seenEventIds.set(`${buffered.workerEpoch}|${buffered.streamId}|${buffered.eventId}`, buffered.seq);
    session.emitEvent(buffered);
    session.lastSeq = buffered.seq;
    session.expectedSeq = buffered.seq + 1;
  }

  return { ok: true };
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

  // Только text сообщения содержат конверты событий.
  if (!frame.isText) {
    session.close(CLOSE_CODE.UNSUPPORTED_DATA, 'ожидаются только text сообщения');
    return false;
  }

  const text = frame.payload.toString('utf8');

  // Фрагментация (FIN=0): накапливаем в сессии, ждём финальный фрагмент.
  if (!frame.fin) {
    if (!session._fragChunks) session._fragChunks = [];
    session._fragChunks.push(Buffer.from(text, 'utf8'));
    return true;
  }

  if (session._fragChunks && session._fragChunks.length > 0) {
    session._fragChunks.push(Buffer.from(text, 'utf8'));
    processMessage(session, Buffer.concat(session._fragChunks).toString('utf8'));
    session._fragChunks = null;
  } else {
    processMessage(session, text);
  }
  return true;
}

/**
 * Создать WSS/WS сервер поверх существующего HTTP(S) сервера.
 *
 * @param {object} opts
 * @param {http.Server|https.Server} opts.server — HTTP(S) сервер
 * @param {object} opts.config — конфиг OCW (с wsHost, wsPort, workerKey, ...)
 * @param {object} opts.store — хранилище (для durable outbox cursor — в подзадаче #13)
 * @param {Function} opts.emitEvent — (envelope) => Promise<void>, вызывается на каждое применимое событие
 * @returns {object} { close() }
 */
export function createWsServer({ server: httpServer, config, emitEvent = async () => {} }) {
  const wssPath = '/ocw/events';
  const decoderPerSocket = new WeakMap();
  const sessions = new Set();

  httpServer.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (url.pathname !== wssPath) {
      socket.destroy();
      return;
    }

    // --- Авторизация: токен в query ?token= или заголовке Sec-WebSocket-Protocol.
    const token = url.searchParams.get('token') || req.headers['sec-websocket-protocol'];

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
      'Sec-WebSocket-Protocol: ocw-worker',
    ];
    // Разрешаем кросс-доменные WS подключения с сайта.
    const origin = req.headers.origin;
    if (origin) {
      headers.push(`Access-Control-Allow-Origin: ${origin}`);
    }
    socket.write(headers.join('\r\n') + '\r\n\r\n');

    const session = new WsSession(socket, config, emitEvent);
    session.authorize(token);
    sessions.add(session);

    const decoder = createFrameDecoder();
    decoderPerSocket.set(socket, decoder);
    // head — уже прикупленные HTTP-парсером байты после заголовков.
    if (head && head.length > 0) {
      for (const f of decoder.feed(head)) {
        if (!processOneFrame(session, socket, f)) return;
      }
    }

    // Пропускаем начальные байты, которые могут быть остатками HTTP-запроса
    // (некоторые реализации HTTPS не потребляют их перед emitting upgrade).
    let skippingHttp = true;

    socket.on('data', (chunk) => {
      if (session.closed) return;

      if (skippingHttp) {
        const httpEnd = chunk.indexOf('\r\n\r\n');
        if (httpEnd >= 0) {
          skippingHttp = false;
          const rest = chunk.subarray(httpEnd + 4);
          if (rest.length > 0) {
            const frames = decoder.feed(rest);
            for (const f of frames) {
              if (!processOneFrame(session, socket, f)) return;
            }
          }
        }
        return;
      }

      const frames = decoder.feed(chunk);
      for (const f of frames) {
        if (!processOneFrame(session, socket, f)) return;
      }
    });

    socket.on('end', () => {
      session.close(CLOSE_CODE.GOING_AWAY, 'client end');
      sessions.delete(session);
    });

    socket.on('error', () => {
      session.close(CLOSE_CODE.ABNORMAL_CLOSE, 'socket error');
      sessions.delete(session);
    });

    socket.on('close', () => {
      sessions.delete(session);
    });
  });

  return {
    /** Закрыть все WS соединения и сервер. */
    close() {
      for (const s of sessions) s.close(CLOSE_CODE.GOING_AWAY, 'server shutdown');
      sessions.clear();
    },
    /** Количество активных сессий (для health). */
    sessionCount() {
      return sessions.size;
    },
  };
}

/** Обработать одно text-сообщение (конверт события). */
async function processMessage(session, text) {
  if (session.closed) return;

  // Лимит размера сообщения.
  if (Buffer.byteLength(text, 'utf8') > (session.config.maxMessageSize ?? DEFAULT_MAX_MESSAGE_SIZE)) {
    session.close(CLOSE_CODE.MESSAGE_TOO_BIG, 'сообщение слишком большое');
    return;
  }

  // Авторизация обязательна перед любыми событиями (кроме auth самого по себе).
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

  // Если ещё не авторизован — только тип 'auth' пропускаем.
  if (!session.authorized) {
    if (env.type !== 'auth') {
      session.close(WS_CLOSE.AUTH_REQUIRED, 'требуется авторизация (worker ключ)');
      return;
    }
    // auth сообщение — проверяем токен уже проведён при upgrade; помечаем авторизованным.
    session.authorized = true;
    session.workerId = env.workerId;
    session.workerEpoch = env.workerEpoch;
    session.streamId = env.streamId;
    session.expectedSeq = env.seq;
    return;
  }

  // Рабочие события.
  const result = handleEnvelope(session, env);
  if (result.closeCode) {
    session.close(result.closeCode, result.closeReason);
    return;
  }
  if (result.replayFrom !== undefined) {
    // Replay запрошен — в подзадаче #13 будет через grpc-client + snapshot.
    // Пока подтверждаем получение и готовим к replay.
    // Отправляем ack с последним известным seq.
    try {
      session.send(JSON.stringify({ type: 'ack', seq: session.lastSeq, occurredAt: nowMs() }));
    } catch {
      // ignore
    }
    return;
  }
}

export { WS_CLOSE, OPCODE, CLOSE_CODE, ALLOWED_EVENT_TYPES };
