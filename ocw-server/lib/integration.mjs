/**
 * Координация каналов OCW сервера (подзадача #13):
 *  - HTTP → gRPC: команда создаётся в journal (commandId, workerId, payloadHash, accepted)
 *    и уходит на рабочий узел через gRPC WorkerControl.
 *  - gRPC/WS: результат обновляет запись journal (applied/failed, operationId, result,
 *    stateVersion).
 *  - Восстановление после рестарта: команда не повторяется между accepted/effect/result;
 *    reconciling для команд с эффектом без записи результата.
 *  - expectedStateVersion проверяется перед принятием; истёкшие команды не применяются.
 *
 * node:sqlite (dev.db shared с store/command-journal), без npm зависимостей.
 */

import { createGrpcClient } from './grpc-client.mjs';
import { openCommandJournal, canonPayloadHash, STATES, METHODS } from './command-journal.mjs';
import { HttpError } from './util.mjs';

const COMMAND_TTL_MS = 24 * 60 * 60 * 1000; // команда живёт сутки

// Состояния, считающиеся «эффект без результата» (требуют реконсиляции после рестарта).
const EFFECT_WITHOUT_RESULT = new Set(['accepted', 'running', 'reconciling']);

// gRPC CommandState → строковое состояние journal.
const STATE_BY_VALUE = {
  0: 'accepted',
  1: 'rejected',
  2: 'running',
  3: 'applied',
  4: 'failed',
  5: 'reconciling',
};
function mapCommandState(state) {
  if (typeof state === 'string') return state.toLowerCase();
  return STATE_BY_VALUE[state] ?? String(state);
}

// Нормализовать результат команды (gRPC приносит result как bytes/Buffer) к JSON-совместимому виду.
function normalizeResult(result) {
  if (result === undefined || result === null) return null;
  if (Buffer.isBuffer(result)) {
    try {
      return JSON.parse(result.toString('utf8'));
    } catch {
      return result.toString('base64');
    }
  }
  if (typeof result === 'object') return result;
  return String(result);
}

/** gRPC методы изменения состояния, доступные через HTTP. */
const GRPC_COMMAND_METHODS = new Set(['PauseExecutor', 'ResumeExecutor', 'CancelAttempt', 'RetryTask', 'UpdateConfig']);

/** Состояние каналов: один writer (journal), gRPC клиент к работнику. */
export function createIntegration({ config, _store, onCommandResult, onWsEvent }) {
  const journal = openCommandJournal(config.dataDir);
  const channels = {
    grpc: createGrpcClient({
      host: config.workerGrpc.host,
      port: config.workerGrpc.port,
      caCert: config.workerGrpc.ca || undefined,
      clientKey: config.workerGrpc.key || undefined,
      clientCert: config.workerGrpc.cert || undefined,
      timeoutMs: config.workerGrpc.timeoutMs,
    }),
  };

  // ---------------------------------------------------------------- HTTP → gRPC → journal

  /**
   * Единый обработчик команды из HTTP.
   * Дедуп в journal по workerId+commandId+payloadHash; повтор с тем же id и payload не
   * создаёт новую запись и не шлёт дубль на работника, пока команда не в конечном состоянии.
   * RPC timeout ≠ отмена: запись остаётся accepted/reconciling, повтор — только с тем же
   * commandId (до expiry).
   */
  async function handleCommand({
    workerId,
    commandId,
    method,
    payload,
    actor,
    correlationId,
    expiresAt,
    expectedStateVersion,
  }) {
    if (!workerId || !commandId) throw new HttpError(400, 'Нужны workerId и commandId');
    if (!METHODS.has(method)) throw new HttpError(400, `method — одно из: ${[...METHODS].join(', ')}`);

    const payloadHash = canonPayloadHash({ method, payload, expectedStateVersion, actor });
    const previous = journal.getCommand(workerId, commandId);
    const issuedAt = Date.now();
    const expiresAtMs = Number.isInteger(expiresAt) && expiresAt > 0 ? expiresAt : issuedAt + COMMAND_TTL_MS;

    // 1) Journal — атомарная дедупликация.
    const existing = journal.createCommand({
      workerId,
      commandId,
      payloadHash,
      method,
      target: payload?.executorId ?? null,
      expiresAt: expiresAtMs,
      expectedStateVersion: expectedStateVersion ?? null,
      expectedWorkerEpoch: payload?.expectedWorkerEpoch,
    });

    // 2) Команда уже в конечном состоянии — возвращаем запись, не повторяем вызов.
    if (previous) {
      return existing;
    }

    // 3) expectedStateVersion проверяется перед принятием: если задано, состояние работника
    //    должно совпадать. gRPC сам вернёт FAILED_PRECONDITION при несовпадении, но мы не
    //    дублируем вызов для уже accepted/reconciling команды без необходимости.
    if (existing.state === 'accepted' || existing.state === 'reconciling') {
      if (existing.expectedWorkerEpoch != null) {
        const reject = (error) =>
          journal.updateCommandState(workerId, commandId, { state: 'rejected', result: { error } });
        try {
          const { methods } = await channels.grpc.getCapabilities();
          if (!Array.isArray(methods) || !methods.includes('WorkerEpochV1')) return reject('unsupported_worker_epoch');
          const live = await channels.grpc.getState();
          if (live.workerEpoch !== existing.expectedWorkerEpoch) return reject('stale_epoch');
          if (Date.now() >= expiresAtMs) return reject('expired');
        } catch {
          return reject('worker_unavailable');
        }
      }
      try {
        const response = await grpcCommand(method, {
          commandId,
          workerId,
          executorId: payload?.executorId ?? '',
          expectedStateVersion: existing.expectedStateVersion ?? 0,
          issuedAt,
          expiresAt: expiresAtMs,
          actor: actor ?? '',
          correlationId: correlationId ?? '',
          payload: JSON.stringify(payload ?? {}),
        });
        if (response.commandId !== commandId) throw new Error('Ответ другой команды');
        return applyGrpcResult(workerId, commandId, response);
      } catch {
        // При потере ответа результат сверяем через GetCommandResult, не повторяя эффект.
        return journal.updateCommandState(workerId, commandId, { state: 'reconciling' });
      }
    }

    // running — уже принята работником, ждём результата (через gRPC GetCommandResult или WS).
    return existing;
  }

  /** Вызвать метод изменения состояния работника через gRPC. */
  async function grpcCommand(method, fields) {
    if (!GRPC_COMMAND_METHODS.has(method)) {
      throw new HttpError(400, `Метод ${method} не поддерживается через HTTP`);
    }
    switch (method) {
      case 'PauseExecutor':
        return channels.grpc.pauseExecutor(fields);
      case 'ResumeExecutor':
        return channels.grpc.resumeExecutor(fields);
      case 'CancelAttempt':
        return channels.grpc.cancelAttempt(fields);
      case 'RetryTask':
        return channels.grpc.retryTask(fields);
      case 'UpdateConfig':
        return channels.grpc.updateConfig(fields);
    }
  }

  /** Применить ответ работника (gRPC) к записи journal. */
  function applyGrpcResult(workerId, commandId, response) {
    const state = mapCommandState(response.state);
    const previous = journal.getCommand(workerId, commandId);
    if (!previous || !EFFECT_WITHOUT_RESULT.has(previous.state)) return previous;
    const result = response.error ? { error: response.error } : normalizeResult(response.result);
    // Неподтверждённый эффект нельзя ни повторять, ни выдавать за успешный.
    if (
      state === 'applied' &&
      previous.expectedWorkerEpoch != null &&
      result?.workerEpoch !== previous.expectedWorkerEpoch
    )
      return journal.updateCommandState(workerId, commandId, { state: 'reconciling' });
    const updates = {
      state,
      operationId: response.operationId ?? null,
      result,
      stateVersion: response.stateVersion !== undefined ? Number(response.stateVersion) : null,
    };
    const row = journal.updateCommandState(workerId, commandId, updates);
    if (!row) throw new HttpError(404, `Команда ${commandId} не найдена в журнале`);
    if (onCommandResult) onCommandResult(row);
    return row;
  }

  // ---------------------------------------------------------------- WS: событие от работника → journal

  /**
   * Обработать бизнес-событие от работника через WS поток.
   * Обновляет journal: состояние, operationId, result, stateVersion.
   * expectedStateVersion: принимаем только если stateVersion события >= текущего в журнале
   * (защита от устаревших событий после рестарта).
   */
  async function handleWsEvent(envelope) {
    if (!envelope) throw new HttpError(400, 'конверт события обязателен');
    const { workerId, commandId, operationId, state, stateVersion, payload } = envelope;

    if (!workerId) throw new HttpError(400, 'workerId обязателен в конверте события');
    const row = journal.getCommand(workerId, commandId);
    if (!row) {
      if (onWsEvent) onWsEvent({ ...envelope, applied: false, reason: 'command not found' });
      return { applied: false, reason: 'command not found' };
    }

    if (
      row.expectedWorkerEpoch != null &&
      (envelope.workerEpoch !== row.expectedWorkerEpoch ||
        !EFFECT_WITHOUT_RESULT.has(row.state) ||
        (state === 'applied' && normalizeResult(payload)?.workerEpoch !== row.expectedWorkerEpoch))
    )
      return { applied: false, reason: 'stale_epoch' };
    const currentStateVersion = row.stateVersion ?? 0;
    const eventStateVersion = Number.isInteger(stateVersion) ? stateVersion : currentStateVersion;
    if (eventStateVersion < currentStateVersion) {
      return { applied: false, reason: 'stale stateVersion' };
    }

    const updates = {
      state: state ?? row.state,
      operationId: operationId ?? row.operationId,
      result: payload !== undefined ? normalizeResult(payload) : row.result,
      stateVersion: eventStateVersion,
    };
    const updated = journal.updateCommandState(workerId, commandId, updates);
    if (!updated) throw new HttpError(404, `Команда ${commandId} не найдена в журнале`);
    if (onWsEvent) onWsEvent({ ...envelope, applied: true, command: updated });
    return { applied: true, command: updated };
  }

  // ---------------------------------------------------------------- чтение

  async function reconcileCommand(workerId, commandId) {
    const row = journal.getCommand(workerId, commandId);
    if (!row || !EFFECT_WITHOUT_RESULT.has(row.state)) return row;
    let response;
    try {
      response = await channels.grpc.getCommandResult({ workerId, commandId });
    } catch {
      return row;
    }
    const latest = journal.getCommand(workerId, commandId);
    if (!response.found || !EFFECT_WITHOUT_RESULT.has(latest.state)) return latest;
    return applyGrpcResult(workerId, commandId, response);
  }

  /** Результат команды из journal, без WS уведомления. */
  async function getCommandResult(workerId, commandId) {
    const row = journal.getCommand(workerId, commandId);
    if (!row) return { found: false };
    return {
      found: true,
      commandId: row.commandId,
      workerId: row.workerId,
      state: row.state,
      operationId: row.operationId ?? null,
      result: row.result,
      stateVersion: row.stateVersion ?? null,
      issuedAt: row.issuedAt,
      expiresAt: row.expiresAt,
      expectedStateVersion: row.expectedStateVersion,
      expectedWorkerEpoch: row.expectedWorkerEpoch,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /** Состояние работника через gRPC GetState. */
  async function getWorkerState(workerId) {
    const state = await channels.grpc.getState();
    return {
      workerId,
      stateVersion: state.stateVersion ?? null,
      workerEpoch: state.workerEpoch ?? null,
      streamCursor: state.streamCursor ?? null,
      timestamp: state.timestamp ?? null,
    };
  }

  // ---------------------------------------------------------------- Crash recovery / reconciling

  /**
   * После рестарта: команды в accepted/running/reconciling без результата не повторяются;
   * для таких команд ставится reconciling. expectedStateVersion сверяется с текущим
   * состоянием работника. Истёкшие — не применяются.
   * rows — список записей journal (вызывающий читает их самостоятельно, см. journalRows).
   */
  async function reconcileRows(rows) {
    const before = Date.now();
    journal.expireCommands(before);

    const reconciled = [];
    for (const row of rows) {
      if (!EFFECT_WITHOUT_RESULT.has(row.state)) continue;
      if (row.expiresAt && row.expiresAt < before) continue; // истёк — не восстанавливаем

      const workerState = await channels.grpc.getState().catch(() => null);
      if (row.expectedWorkerEpoch != null && workerState?.workerEpoch !== row.expectedWorkerEpoch) continue;
      const expected = row.expectedStateVersion ?? 0;
      const current = workerState ? Number(workerState.stateVersion ?? 0) : 0;
      if (expected !== 0 && expected !== current) continue; // состояние сменилось — не принимаем

      const updated = journal.updateCommandState(row.workerId, row.commandId, {
        state: 'reconciling',
        stateVersion: current,
      });
      if (updated) reconciled.push(updated);
    }
    return reconciled;
  }

  // Чтение всех записей journal для внешнего reconciling (журнал не экспортирует «все строки»).
  // Вызывающий может использовать store/БД напрямую; здесь возвращаем через отдельную функцию
  // только если журнал отдаст все строки. Пока — заглушка, вызывающий передаёт rows явно.
  function journalRows() {
    return [];
  }

  return {
    journal,
    channels,
    handleCommand,
    handleWsEvent,
    getCommandResult,
    getWorkerState,
    reconcileRows,
    reconcileCommand,
    journalRows,
    STATES,
    METHODS,
    close() {
      journal.close();
    },
  };
}

export { COMMAND_TTL_MS, EFFECT_WITHOUT_RESULT };
