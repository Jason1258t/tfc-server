/**
 * WebSocket фреймирование (RFC 6455) поверх только node:crypto / Buffer.
 * Кодирование и декодирование фреймов, маскирование, опкоды, фрагментация.
 * Без npm-зависимостей.
 *
 * Фрейм:
 *   0                   1                   2                   3
 *   0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9
 *   +-+-+-+-+-------+-+-------------+-------------------------------+
 *   |FIN|RSV1|RSV2|RSV3|Opcode |  Mask | Payload length ...        |
 *   +-+-+-+-+-------+-+-------------+-------------------------------+
 *   | Extended payload length (if len 126/127) ...                  |
 *   +---------------------------------------------------------------+
 *   | Masking-key (if MASK set) ...                                 |
 *   +---------------------------------------------------------------+
 *   | Payload data ...                                              |
 *   +---------------------------------------------------------------+
 */

import { randomBytes } from 'node:crypto';

const OPCODE = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
};

/** Стандартные коды закрытия WebSocket. */
const CLOSE_CODE = {
  NORMAL: 1000,
  GOING_AWAY: 1001,
  PROTOCOL_ERROR: 1002,
  UNSUPPORTED_DATA: 1003,
  NO_STATUS: 1005,
  ABNORMAL_CLOSE: 1006,
  INVALID_PAYLOAD: 1007,
  POLICY_VIOLATION: 1008,
  MESSAGE_TOO_BIG: 1009,
  MANDATORY_EXTENSION: 1010,
  INTERNAL_ERROR: 1011,
  SERVICE_RESTART: 1012,
  TRY_AGAIN_LATER: 1013,
  BAD_GATEWAY: 1014,
  TLS_HANDSHAKE: 1015,
};

const MAX_FRAME_HEADER = 14;

/**
 * Закодировать сообщение в WebSocket фрейм (Buffer).
 *
 * @param {string|Buffer} payload — текст (UTF-8) или бинарные данные
 * @param {object} [opts]
 * @param {number} [opts.opcode] — OPCODE.TEXT по умолчанию
 * @param {boolean} [opts.fin] — конечный фрагмент (true по умолчанию)
 * @param {boolean} [opts.mask] — маскировать (клиент → сервер маскирует; сервер → клиент нет)
 * @param {Buffer} [opts.maskKey] — 4-байтовая маска (генерируется, если нужно)
 * @returns {Buffer} готовый фрейм
 */
export function encodeFrame(payload, { opcode = OPCODE.TEXT, fin = true, mask = false, maskKey } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  let header = Buffer.alloc(2);
  header[0] = b0;

  const len = data.length;

  if (len < 126) {
    header[1] = mask ? 0x80 | len : len;
  } else if (len <= 0xffff) {
    header[1] = mask ? 0x80 | 126 : 126;
    const ext = Buffer.alloc(2);
    ext.writeUInt16BE(len, 0);
    header = Buffer.concat([header, ext]);
  } else {
    header[1] = mask ? 0x80 | 127 : 127;
    const ext = Buffer.alloc(8);
    ext.writeBigUInt64BE(BigInt(len), 0);
    header = Buffer.concat([header, ext]);
  }

  let frame = header;
  if (mask) {
    const key = maskKey || randomBytes(4);
    frame = Buffer.concat([frame, key]);
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) masked[i] = data[i] ^ key[i % 4];
    frame = Buffer.concat([frame, masked]);
  } else {
    frame = Buffer.concat([frame, data]);
  }
  return frame;
}

/**
 * Закодировать фрейм закрытия (Close) с кодом и опциональной причиной.
 *
 * @param {object} [opts]
 * @param {number} [opts.code] — код закрытия (1000 по умолчанию)
 * @param {string} [opts.reason] — текст причины (UTF-8)
 * @param {boolean} [opts.mask] — маскировать (клиент → сервер)
 * @param {Buffer} [opts.maskKey]
 * @returns {Buffer}
 */
export function closeFrame({ code = CLOSE_CODE.NORMAL, reason = '', mask = false, maskKey } = {}) {
  const codeBuf = Buffer.alloc(2);
  codeBuf.writeUInt16BE(code, 0);
  const reasonBuf = Buffer.from(reason, 'utf8');
  const payload = Buffer.concat([codeBuf, reasonBuf]);
  return encodeFrame(payload, { opcode: OPCODE.CLOSE, fin: true, mask, maskKey });
}

/**
 * Закодировать фрейм Ping/Pong.
 *
 * @param {object} [opts]
 * @param {number} [opts.opcode] — OPCODE.PING или OPCODE.PONG
 * @param {Buffer|string} [opts.payload] — данные ping (echo в pong)
 * @param {boolean} [opts.mask]
 * @param {Buffer} [opts.maskKey]
 * @returns {Buffer}
 */
export function pingPongFrame({ opcode = OPCODE.PING, payload = Buffer.alloc(0), mask = false, maskKey } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  return encodeFrame(data, { opcode, fin: true, mask, maskKey });
}

/**
 * Декодер потока WebSocket фреймов.
 * Накапливает байты, возвращает готовые фреймы по мере прибытия.
 *
 * @returns {object} { feed(buffer) → Frame[], remainder() }
 */
export function createFrameDecoder(capacity = 0) {
  // Большие кадры статистики не должны копировать весь накопленный префикс при каждом чтении TLS.
  const storage = capacity ? Buffer.allocUnsafe(capacity) : null;
  let buffer = Buffer.alloc(0);

  /** Получить фреймы из накопленных байт. Можно вызывать многократно. */
  function feed(chunk) {
    if (chunk && storage) {
      if (buffer.length + chunk.length > capacity) throw Error('Слишком большой кадр');
      if (buffer.byteOffset !== storage.byteOffset) buffer.copy(storage);
      storage.set(chunk, buffer.length);
      buffer = storage.subarray(0, buffer.length + chunk.length);
    } else if (chunk) buffer = Buffer.concat([buffer, chunk]);
    const frames = [];
    while (buffer.length >= 2) {
      const parsed = tryParseFrame(buffer);
      if (!parsed) break;
      frames.push(parsed.frame);
      buffer = buffer.subarray(parsed.consumed);
    }
    return frames;
  }

  /** Оставить неполный хвост (для close при обрыве соединения). */
  function remainder() {
    return buffer;
  }

  return { feed, remainder };
}

/** Попытка распарсить один фрейм из буфера. Возвращает null если данных мало. */
function tryParseFrame(buf) {
  if (buf.length < 2) return null;

  const b0 = buf[0];
  const b1 = buf[1];
  const fin = (b0 & 0x80) !== 0;
  const rsv = (b0 & 0x70) >> 4;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  const len = b1 & 0x7f;

  // RSV bits должны быть 0, если нет согласованных расширений.
  if (rsv !== 0) {
    return {
      frame: {
        fin,
        rsv,
        opcode,
        masked: false,
        payload: Buffer.alloc(0),
        isClose: false,
        closeCode: null,
        closeReason: '',
        _error: { code: CLOSE_CODE.PROTOCOL_ERROR, reason: 'RSV != 0' },
      },
      consumed: buf.length,
    };
  }

  let offset = 2;
  let payloadLen;

  if (len === 126) {
    if (buf.length < 4) return null;
    payloadLen = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    const high = buf.readUInt32BE(2);
    if (high !== 0) {
      return {
        frame: {
          fin,
          rsv,
          opcode,
          masked: false,
          payload: Buffer.alloc(0),
          isClose: false,
          closeCode: null,
          closeReason: '',
          _error: { code: CLOSE_CODE.MESSAGE_TOO_BIG, reason: 'Payload too large' },
        },
        consumed: buf.length,
      };
    }
    payloadLen = Number(buf.readBigUInt64BE(2));
    offset = 10;
  } else {
    payloadLen = len;
    offset = 2;
  }

  let maskKey = null;
  if (masked) {
    if (buf.length < offset + 4) return null;
    maskKey = buf.subarray(offset, offset + 4);
    offset += 4;
  }

  if (buf.length < offset + payloadLen) return null;

  let payload = buf.subarray(offset, offset + payloadLen);
  if (masked && maskKey) {
    payload = unmask(payload, maskKey);
  }

  const consumed = offset + payloadLen;

  return {
    frame: {
      fin,
      rsv,
      opcode,
      masked,
      payload, // Buffer (для TEXT — UTF-8)
      isText: opcode === OPCODE.TEXT,
      isBinary: opcode === OPCODE.BINARY,
      isClose: opcode === OPCODE.CLOSE,
      isPing: opcode === OPCODE.PING,
      isPong: opcode === OPCODE.PONG,
      isContinuation: opcode === OPCODE.CONTINUATION,
      closeCode: opcode === OPCODE.CLOSE && payload.length >= 2 ? payload.readUInt16BE(0) : null,
      closeReason: opcode === OPCODE.CLOSE && payload.length > 2 ? payload.subarray(2).toString('utf8') : '',
    },
    consumed,
  };
}

/** Расшифровать маскированный payload (маска XOR, на месте). */
function unmask(data, key) {
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[i] ^ key[i % 4];
  return out;
}

export { OPCODE, CLOSE_CODE, MAX_FRAME_HEADER };
