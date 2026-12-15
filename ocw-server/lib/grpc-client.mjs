/**
 * gRPC клиент WorkerControl поверх node:http2 с mTLS, deadlines и protobuf framing.
 * Без npm-зависимостей — только node:http2, node:tls, node:crypto, node:fs.
 *
 * gRPC over HTTP/2 wire format:
 *   POST /<package>.<service>/<Method>
 *   Content-Type: application/grpc
 *   TE: trailers
 *   Body: gRPC frame — 1 byte compression flag (0=none) + 4 bytes big-endian length + protobuf message
 *   Response trailers: grpc-status, grpc-message
 *
 * mTLS: клиент предъявляет серверный CA + собственный клиентский сертификат/ключ;
 *       сервер проверяет клиентский сертификат, клиент проверяет серверный через CA.
 * Deadline: AbortSignal.timeout — при истечении срока поток отменяется, grpc-status = 4 (DEADLINE_EXCEEDED).
 */

import http2 from 'node:http2';
import fs from 'node:fs';
import { encodeMessage, decodeMessage, payloadHash } from './protobuf.mjs';

// ---------------------------------------------------------------- protobuf схема WorkerControl

const CommandState = {
  ACCEPTED: 0,
  REJECTED: 1,
  RUNNING: 2,
  APPLIED: 3,
  FAILED: 4,
  RECONCILING: 5,
};

const CommandStateByValue = {
  0: 'ACCEPTED',
  1: 'REJECTED',
  2: 'RUNNING',
  3: 'APPLIED',
  4: 'FAILED',
  5: 'RECONCILING',
};

const SCHEMAS = {
  GetCapabilitiesRequest: {
    fields: {},
  },
  CapabilitiesResponse: {
    fields: {
      1: { name: 'version', type: 'string' },
      2: { name: 'methods', type: 'string', repeated: true },
      3: { name: 'maxMessageSize', type: 'int32' },
    },
  },
  GetStateRequest: {
    fields: {},
  },
  GetStateResponse: {
    fields: {
      1: { name: 'stateVersion', type: 'int64' },
      2: { name: 'workerEpoch', type: 'int64' },
      3: { name: 'streamCursor', type: 'string' },
      4: { name: 'timestamp', type: 'int64' },
    },
  },
  CommandRequest: {
    fields: {
      1: { name: 'commandId', type: 'string' },
      2: { name: 'workerId', type: 'string' },
      3: { name: 'executorId', type: 'string' },
      4: { name: 'taskId', type: 'string' },
      5: { name: 'attemptId', type: 'string' },
      6: { name: 'expectedStateVersion', type: 'int64' },
      7: { name: 'issuedAt', type: 'int64' },
      8: { name: 'expiresAt', type: 'int64' },
      9: { name: 'actor', type: 'string' },
      10: { name: 'correlationId', type: 'string' },
      11: { name: 'payload', type: 'bytes' },
    },
  },
  CommandResponse: {
    fields: {
      1: { name: 'commandId', type: 'string' },
      2: { name: 'state', type: 'enum', enum: CommandState },
      3: { name: 'operationId', type: 'string' },
      4: { name: 'result', type: 'bytes' },
      5: { name: 'stateVersion', type: 'int64' },
      6: { name: 'error', type: 'string' },
      7: { name: 'retryable', type: 'bool' },
    },
  },
  GetCommandResultRequest: {
    fields: {
      1: { name: 'commandId', type: 'string' },
      2: { name: 'workerId', type: 'string' },
    },
  },
  GetCommandResultResponse: {
    fields: {
      1: { name: 'state', type: 'enum', enum: CommandState },
      2: { name: 'operationId', type: 'string' },
      3: { name: 'result', type: 'bytes' },
      4: { name: 'stateVersion', type: 'int64' },
      5: { name: 'found', type: 'bool' },
    },
  },
};

// gRPC status codes
const GRPC_STATUS = {
  OK: 0,
  CANCELLED: 1,
  UNKNOWN: 2,
  INVALID_ARGUMENT: 3,
  DEADLINE_EXCEEDED: 4,
  NOT_FOUND: 5,
  ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7,
  RESOURCE_EXHAUSTED: 8,
  FAILED_PRECONDITION: 9,
  ABORTED: 10,
  OUT_OF_RANGE: 11,
  UNIMPLEMENTED: 12,
  INTERNAL: 13,
  UNAVAILABLE: 14,
  DATA_LOSS: 15,
  UNAUTHENTICATED: 16,
};

const SERVICE = 'worker_control.WorkerControl';

// ---------------------------------------------------------------- gRPC framing

/** Обернуть protobuf сообщение в gRPC frame (5-байтовый заголовок). */
function grpcFrame(messageBytes) {
  const frame = Buffer.alloc(5 + messageBytes.length);
  frame[0] = 0; // compression: none
  frame.writeUInt32BE(messageBytes.length, 1);
  messageBytes.copy(frame, 5);
  return frame;
}

/** Распарсить gRPC frame из тела ответа: вернуть protobuf message bytes (без 5-байтового заголовка). */
function parseGrpcFrame(body) {
  if (body.length < 5) return Buffer.alloc(0);
  const compression = body[0];
  if (compression !== 0) {
    // сжатие не поддерживается в этой минимальной реализации
  }
  const length = body.readUInt32BE(1);
  return body.subarray(5, 5 + length);
}

// ---------------------------------------------------------------- клиент

/**
 * Создать gRPC клиент WorkerControl.
 *
 * @param {object} opts
 * @param {string} opts.host — хост воркера
 * @param {number} opts.port — порт воркера (HTTP/2 с mTLS)
 * @param {string} [opts.caCert] — путь к CA сертификату сервера (для проверки сервера клиентом)
 * @param {string} [opts.clientKey] — путь к приватному ключу клиента (mTLS)
 * @param {string} [opts.clientCert] — путь к сертификату клиента (mTLS)
 * @param {number} [opts.timeoutMs] — дедлайн по умолчанию для вызовов (мс)
 * @returns {object} клиент с методом invoke и 8 высокоуровневыми методами
 */
export function createGrpcClient({ host, port, caCert, clientKey, clientCert, timeoutMs = 10000 }) {
  const tlsOptions = {
    rejectUnauthorized: true,
  };

  if (caCert) {
    tlsOptions.ca = [fs.readFileSync(caCert)];
  }
  if (clientCert) {
    tlsOptions.cert = fs.readFileSync(clientCert);
  }
  if (clientKey) {
    tlsOptions.key = fs.readFileSync(clientKey);
  }

  // node:http2 поднимает TLS соединение по URL https://.
  // tlsOptions (ca, cert, key, rejectUnauthorized) передаются как опции tls;
  // host и порт берутся из URL — не дублировать их в options.
  function connectSession() {
    return http2.connect(`https://${host}:${port}`, tlsOptions);
  }

  /**
   * Вызвать один gRPC метод.
   *
   * @param {string} method — имя метода (GetCapabilities, GetState, ...)
   * @param {Buffer} requestPayload — уже zakодированный protobuf запрос
   * @param {object} [opts]
   * @param {number} [opts.deadlineMs] — дедлайн вызова (мс, по умолчанию timeoutMs клиента)
   * @param {boolean} [opts.expectProto] — декодировать ли тело ответа как protobuf
   * @param {object} [opts.metadata] — дополнительные gRPC заголовки (метаданные)
   * @returns {Promise<{statusCode, grpcStatus, grpcMessage, payload}>}
   */
  async function invoke(method, requestPayload, { deadlineMs, expectProto = true, metadata } = {}) {
    const path = `/${SERVICE}/${method}`;
    const frame = grpcFrame(requestPayload);
    const effectiveDeadline = deadlineMs !== undefined ? deadlineMs : timeoutMs;

    return new Promise((resolve, reject) => {
      const session = connectSession();
      const controller = new AbortController();

      let settled = false;
      let reqRef = null; // ссылка на ClientRequest, устанавливается после connect
      let timeoutIdRef = null; // ссылка на активный таймаут дедлайна

      const cleanup = () => {
        clearTimeout(timeoutIdRef);
        try {
          session.close();
        } catch {
          // ignore
        }
      };

      const finish = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      session.on('error', (err) => {
        fail(err);
      });

      // Дедлайн: при истечении срока отменяем вызов и уничтожаем запрос.
      const deadlineHandler = () => {
        if (!settled && reqRef) {
          settled = true;
          cleanup();
          try {
            reqRef.destroy(new Error('RPC deadline exceeded'));
          } catch {
            // ignore
          }
          reject(new Error(`RPC deadline exceeded (${effectiveDeadline} ms)`));
        } else if (!settled) {
          settled = true;
          cleanup();
          reject(new Error(`RPC deadline exceeded (${effectiveDeadline} ms)`));
        }
      };

      if (effectiveDeadline && effectiveDeadline > 0) {
        timeoutIdRef = setTimeout(() => {
          controller.abort();
          deadlineHandler();
        }, effectiveDeadline);
      }

      session.on('connect', () => {
        if (settled) {
          // Дедлайн уже истёк, пока не соединились — не отправляем запрос
          try {
            session.close();
          } catch {
            // ignore
          }
          return;
        }
        const headers = {
          ':method': 'POST',
          ':path': path,
          'content-type': 'application/grpc',
          te: 'trailers',
          ...metadata,
        };

        let req;
        try {
          req = session.request(headers, { signal: controller.signal });
        } catch (err) {
          fail(err);
          return;
        }
        reqRef = req;

        const responseChunks = [];
        let responseTrailers = {};
        let statusCode = null;

        req.on('response', (respHeaders) => {
          statusCode = Number(respHeaders[':status'] ?? 0);
        });

        req.on('data', (chunk) => {
          responseChunks.push(chunk);
        });

        req.on('trailers', (trailers) => {
          responseTrailers = trailers;
        });

        req.on('close', () => {
          if (controller.signal.aborted) return; // дедлайн истёк — не резолвить
          const body = Buffer.concat(responseChunks);
          const grpcStatus = Number(responseTrailers['grpc-status'] ?? 0);
          const grpcMessage = String(responseTrailers['grpc-message'] ?? '');

          let payload = null;
          if (body.length > 0 && expectProto) {
            payload = parseGrpcFrame(body);
          } else if (body.length > 0) {
            payload = body;
          }

          finish({ statusCode, grpcStatus, grpcMessage, payload });
        });

        req.on('error', (err) => {
          fail(err);
        });

        req.end(frame);
      });
    });
  }

  // ---------------------------------------------------------------- высокоуровневые методы

  /** Энкодировать CommandRequest, добавить payload hash в метаданные. */
  function buildCommandRequest(fields) {
    const { payload, ...rest } = fields;
    const payloadBuf = payload !== undefined ? Buffer.from(payload) : Buffer.alloc(0);
    const request = {
      commandId: rest.commandId ?? '',
      workerId: rest.workerId ?? '',
      executorId: rest.executorId ?? '',
      taskId: rest.taskId ?? '',
      attemptId: rest.attemptId ?? '',
      expectedStateVersion: rest.expectedStateVersion ?? 0,
      issuedAt: rest.issuedAt ?? Date.now(),
      expiresAt: rest.expiresAt ?? 0,
      actor: rest.actor ?? '',
      correlationId: rest.correlationId ?? '',
      payload: payloadBuf,
    };
    return { request, payloadHash: payloadHash(payloadBuf) };
  }

  /** Декодировать CommandResponse (уже расшифрованный объект): enum state → строку. */
  function decodeCommandResponse(decoded) {
    if (decoded.state !== undefined) {
      decoded.state = CommandStateByValue[decoded.state] ?? String(decoded.state);
    }
    return decoded;
  }

  async function unary(methodName, requestSchema, responseSchema, requestObj, opts = {}) {
    const requestPayload = encodeMessage(requestObj, SCHEMAS[requestSchema]);
    const { payload, grpcStatus, grpcMessage, statusCode } = await invoke(methodName, requestPayload, opts);

    if (grpcStatus !== 0) {
      const err = new Error(grpcMessage || `gRPC ошибка ${grpcStatus}`);
      err.grpcStatus = grpcStatus;
      err.statusCode = statusCode;
      throw err;
    }

    if (responseSchema) {
      return decodeMessage(payload, SCHEMAS[responseSchema]);
    }
    return payload;
  }

  /**
   * Получить возможности воркера.
   * @returns {Promise<{version, methods[], maxMessageSize}>}
   */
  async function getCapabilities(opts = {}) {
    const result = await unary('GetCapabilities', 'GetCapabilitiesRequest', 'CapabilitiesResponse', {}, opts);
    return result;
  }

  /**
   * Получить состояние воркера.
   * @returns {Promise<{stateVersion, workerEpoch, streamCursor, timestamp}>}
   */
  async function getState(opts = {}) {
    const result = await unary('GetState', 'GetStateRequest', 'GetStateResponse', {}, opts);
    return result;
  }

  /**
   * Поставить исполнителя на паузу (изменение состояния).
   */
  async function pauseExecutor(fields, opts = {}) {
    const { request, payloadHash: ph } = buildCommandRequest(fields);
    const metadata = { 'x-payload-hash-bin': ph };
    const result = await unary('PauseExecutor', 'CommandRequest', 'CommandResponse', request, { ...opts, metadata });
    return decodeCommandResponse(result);
  }

  /**
   * Снять исполнителя с паузы (изменение состояния).
   */
  async function resumeExecutor(fields, opts = {}) {
    const { request, payloadHash: ph } = buildCommandRequest(fields);
    const metadata = { 'x-payload-hash-bin': ph };
    const result = await unary('ResumeExecutor', 'CommandRequest', 'CommandResponse', request, { ...opts, metadata });
    return decodeCommandResponse(result);
  }

  /**
   * Отменить попытку (изменение состояния).
   */
  async function cancelAttempt(fields, opts = {}) {
    const { request, payloadHash: ph } = buildCommandRequest(fields);
    const metadata = { 'x-payload-hash-bin': ph };
    const result = await unary('CancelAttempt', 'CommandRequest', 'CommandResponse', request, { ...opts, metadata });
    return decodeCommandResponse(result);
  }

  /**
   * Повторить задачу (изменение состояния).
   */
  async function retryTask(fields, opts = {}) {
    const { request, payloadHash: ph } = buildCommandRequest(fields);
    const metadata = { 'x-payload-hash-bin': ph };
    const result = await unary('RetryTask', 'CommandRequest', 'CommandResponse', request, { ...opts, metadata });
    return decodeCommandResponse(result);
  }

  /**
   * Обновить конфигурацию (изменение состояния).
   */
  async function updateConfig(fields, opts = {}) {
    const { request, payloadHash: ph } = buildCommandRequest(fields);
    const metadata = { 'x-payload-hash-bin': ph };
    const result = await unary('UpdateConfig', 'CommandRequest', 'CommandResponse', request, { ...opts, metadata });
    return decodeCommandResponse(result);
  }

  /**
   * Получить результат выполнения команды.
   * @param {object} fields — { commandId, workerId }
   * @returns {Promise<{state, operationId, result, stateVersion, found}>}
   */
  async function getCommandResult(fields, opts = {}) {
    const request = {
      commandId: fields.commandId ?? '',
      workerId: fields.workerId ?? '',
    };
    const result = await unary(
      'GetCommandResult',
      'GetCommandResultRequest',
      'GetCommandResultResponse',
      request,
      opts,
    );
    // Преобразуем enum state в строку
    if (result.state !== undefined) {
      result.state = CommandStateByValue[result.state] ?? String(result.state);
    }
    return result;
  }

  return {
    invoke,
    getCapabilities,
    getState,
    pauseExecutor,
    resumeExecutor,
    cancelAttempt,
    retryTask,
    updateConfig,
    getCommandResult,
    CommandState,
    GRPC_STATUS,
  };
}
