/**
 * Минимальный protobuf энкодер/декодер для gRPC WorkerControl.
 * Без npm-зависимостей — только node:crypto (sha256 для payload hash).
 *
 * Поддерживаемые типы полей:
 *   string   — wire type 2 (length-delimited, UTF-8)
 *   int32    — wire type 0 (varint)
 *   int64    — wire type 0 (varint, безопасное число JS)
 *   bool     — wire type 0 (varint 0/1)
 *   bytes    — wire type 2 (length-delimited)
 *   enum     — wire type 0 (varint, числовое значение)
 *   message  — wire type 2 (length-delimited, рекурсивный вложенный объект)
 *   repeated — каждое значение кодируется отдельно с тем же полем (тег)
 *
 * Схема сообщения:
 *   {
 *     fields: {
 *       "1": { name: 'commandId', type: 'string' },
 *       "2": { name: 'state', type: 'enum', enum: CommandState },
 *       "3": { name: 'methods', type: 'string', repeated: true },
 *     }
 *   }
 *
 * k bản: field key = (field_number << 3) | wire_type.
 */

import { createHash } from 'node:crypto';

// ---------------------------------------------------------------- varint

/** Кодирует неотрицательное целое в protobuf varint. */
export function encodeVarint(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Некорректный varint');
  const bytes = [];
  let v = value;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    let byte = v & 0x7f;
    v = Math.floor(v / 128);
    if (v !== 0) byte |= 0x80;
    bytes.push(byte);
    if (v === 0) break;
  }
  return Buffer.from(bytes);
}

/** Декодирует varint из буфера начиная со смещения. Возвращает { value, offset }. */
export function decodeVarint(buffer, offset) {
  let result = 0;
  let shift = 0;
  let byte;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    byte = buffer[offset];
    offset += 1;
    if (byte === undefined || shift > 49) throw new Error('Некорректный varint');
    result += (byte & 0x7f) * 2 ** shift;
    if (!Number.isSafeInteger(result)) throw new Error('Слишком большой varint');
    if (!(byte & 0x80)) break;
    shift += 7;
  }
  return { value: result, offset };
}

/** Размер varint в байтах. */
export function varintSize(value) {
  return encodeVarint(value).length;
}

// ---------------------------------------------------------------- wire types

const WIRE = {
  VARINT: 0,
  FIXED64: 1,
  LENGTH_DELIMITED: 2,
  FIXED32: 5,
};

/** Тег поля: (fieldNumber << 3) | wireType. */
function fieldTag(fieldNumber, wireType) {
  return (fieldNumber << 3) | wireType;
}

/** Wire type для типа поля protobuf. */
function wireTypeFor(fieldType) {
  switch (fieldType) {
    case 'string':
    case 'bytes':
    case 'message':
      return WIRE.LENGTH_DELIMITED;
    case 'bool':
    case 'int32':
    case 'int64':
    case 'enum':
      return WIRE.VARINT;
    default:
      throw new Error(`Неизвестный protobuf тип поля: ${fieldType}`);
  }
}

/** Пропустить поле по wire type, вернуть смещение после значения. */
function skipField(buffer, offset, wireType) {
  switch (wireType) {
    case WIRE.VARINT: {
      const { offset: next } = decodeVarint(buffer, offset);
      return next;
    }
    case WIRE.FIXED64:
      return offset + 8;
    case WIRE.LENGTH_DELIMITED: {
      const { value: len, offset: afterLen } = decodeVarint(buffer, offset);
      return afterLen + len;
    }
    case WIRE.FIXED32:
      return offset + 4;
    default:
      throw new Error(`Неизвестный protobuf wire type: ${wireType}`);
  }
}

// ---------------------------------------------------------------- encode

/** Закодировать одно поле сообщения. */
function encodeField(fieldNumber, fieldType, value, field) {
  const parts = [];
  const encodeValue = (val) => {
    switch (fieldType) {
      case 'string':
        return encodeLengthDelimited(Buffer.from(String(val), 'utf8'));
      case 'bool':
        return encodeVarint(val ? 1 : 0);
      case 'int32':
      case 'int64':
      case 'enum':
        return encodeVarint(Number(val));
      case 'bytes':
        return encodeLengthDelimited(Buffer.from(val));
      case 'message':
        return encodeLengthDelimited(encodeMessage(val, field.messageSchema));
      default:
        throw new Error(`Неизвестный protobuf тип поля: ${fieldType}`);
    }
  };

  const wt = wireTypeFor(fieldType);
  if (field.repeated && Array.isArray(value)) {
    for (const item of value) {
      const tag = encodeVarint(fieldTag(fieldNumber, wt));
      const body = encodeValue(item);
      parts.push(Buffer.concat([tag, body]));
    }
  } else {
    const tag = encodeVarint(fieldTag(fieldNumber, wt));
    const body = encodeValue(value);
    parts.push(Buffer.concat([tag, body]));
  }
  return Buffer.concat(parts);
}

/** Длина-delimited блок: varint длина + байты. */
function encodeLengthDelimited(bytes) {
  return Buffer.concat([encodeVarint(bytes.length), bytes]);
}

/** Закодировать объект сообщения в protobuf бинарь по схеме. */
export function encodeMessage(obj, schema) {
  if (!schema || !schema.fields) throw new Error('Схема сообщения не задана');
  const parts = [];
  const fieldNumbers = Object.keys(schema.fields)
    .map(Number)
    .sort((a, b) => a - b);
  for (const fieldNum of fieldNumbers) {
    const field = schema.fields[String(fieldNum)];
    const value = obj[field.name];
    if (value === undefined || value === null) continue;
    parts.push(encodeField(fieldNum, field.type, value, field));
  }
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- decode

/** Декодировать одно поле сообщения. */
function decodeField(buffer, offset, fieldNumber, wireType, field) {
  switch (wireType) {
    case WIRE.VARINT: {
      const { value, offset: next } = decodeVarint(buffer, offset);
      const finalValue = field.type === 'bool' ? value !== 0 : value;
      return { value: finalValue, offset: next };
    }
    case WIRE.LENGTH_DELIMITED: {
      const { value: len, offset: afterLen } = decodeVarint(buffer, offset);
      const raw = buffer.subarray(afterLen, afterLen + len);
      let value;
      switch (field.type) {
        case 'string':
          value = raw.toString('utf8');
          break;
        case 'bytes':
          value = Buffer.from(raw);
          break;
        case 'message':
          value = decodeMessage(raw, field.messageSchema);
          break;
        default:
          throw new Error(`Тип ${field.type} не поддерживает length-delimited`);
      }
      return { value, offset: afterLen + len };
    }
    default:
      throw new Error(`Неподдерживаемый wire type ${wireType} для поля ${field.name}`);
  }
}

/** Декодировать protobuf бинарь в объект по схеме. */
export function decodeMessage(buffer, schema) {
  if (!schema || !schema.fields) throw new Error('Схема сообщения не задана');
  const obj = {};
  let offset = 0;
  while (offset < buffer.length) {
    const { value: tag, offset: afterTag } = decodeVarint(buffer, offset);
    const fieldNumber = tag >> 3;
    const wireType = tag & 0x7;
    const field = schema.fields[String(fieldNumber)];
    if (!field) {
      offset = skipField(buffer, afterTag, wireType);
      continue;
    }
    const { value, offset: nextOffset } = decodeField(buffer, afterTag, fieldNumber, wireType, field);
    if (field.repeated) {
      if (!Array.isArray(obj[field.name])) obj[field.name] = [];
      obj[field.name].push(value);
    } else {
      obj[field.name] = value;
    }
    offset = nextOffset;
  }
  return obj;
}

// ---------------------------------------------------------------- hashing

/** sha256 hex от payload (bytes) — для command-journal дедупликации. */
export function payloadHash(payload) {
  if (payload === undefined || payload === null) return createHash('sha256').update('').digest('hex');
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  return createHash('sha256').update(data).digest('hex');
}
