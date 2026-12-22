/**
 * Журнал команд gRPC WorkerControl OCW сервера: <DATA_DIR>/dev.db (таблица command_journal).
 * Атомарная дедупликация команд по ключу workerId+commandId с payload hash.
 * Журнал переживает рестарт сервера (хранится в dev.db).
 * node:sqlite, WAL режим, без npm зависимостей.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { HttpError, SHA256_RE } from './util.mjs';

const { DatabaseSync } = await import('node:sqlite');

const STATES = new Set(['accepted', 'rejected', 'running', 'applied', 'failed', 'reconciling']);

const METHODS = new Set([
  'GetCapabilities',
  'GetState',
  'PauseExecutor',
  'ResumeExecutor',
  'CancelAttempt',
  'RetryTask',
  'UpdateConfig',
  'GetCommandResult',
]);

const SCHEMA = `
create table if not exists command_journal (
  commandId text not null,
  workerId text not null,
  payloadHash text not null,
  method text not null,
  target text,
  state text not null check (state in ('accepted','rejected','running','applied','failed','reconciling')),
  operationId text,
  result text,
  stateVersion integer,
  issuedAt integer,
  expiresAt integer,
  expectedStateVersion integer,
  expectedWorkerEpoch integer,
  createdAt integer not null,
  updatedAt integer not null,
  primary key (workerId, commandId)
);`;

function canonPayloadHash(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function rowToCommand(r) {
  if (!r) return null;
  return {
    commandId: r.commandId,
    workerId: r.workerId,
    payloadHash: r.payloadHash,
    method: r.method,
    target: r.target ?? null,
    state: r.state,
    operationId: r.operationId ?? null,
    result: r.result ? JSON.parse(r.result) : null,
    stateVersion: r.stateVersion ?? null,
    issuedAt: r.issuedAt ?? null,
    expiresAt: r.expiresAt ?? null,
    expectedWorkerEpoch: r.expectedWorkerEpoch ?? null,
    expectedStateVersion: r.expectedStateVersion ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export function openCommandJournal(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'dev.db'));
  db.exec('pragma journal_mode = wal');
  db.exec('pragma foreign_keys = off');
  db.exec(SCHEMA);
  if (
    !db
      .prepare('pragma table_info(command_journal)')
      .all()
      .some((c) => c.name === 'expectedWorkerEpoch')
  )
    db.exec('alter table command_journal add column expectedWorkerEpoch integer');

  const insertRow = db.prepare(
    `insert into command_journal (commandId, workerId, payloadHash, method, target, state,
      operationId, result, stateVersion, issuedAt, expiresAt, expectedStateVersion, expectedWorkerEpoch, createdAt, updatedAt)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const selectRow = db.prepare(`select * from command_journal where workerId = ? and commandId = ?`);

  const updateState = db.prepare(
    `update command_journal set state = ?, operationId = coalesce(?, operationId), result = coalesce(?, result),
      stateVersion = coalesce(?, stateVersion), updatedAt = ?
     where workerId = ? and commandId = ? and state in ('accepted','running','reconciling')`,
  );

  const markExpired = db.prepare(
    `update command_journal set state = 'rejected', updatedAt = ?
     where expiresAt < ? and state = 'accepted' and expectedWorkerEpoch is null`,
  );

  const tx = (fn) => {
    db.exec('begin immediate');
    try {
      const res = fn();
      db.exec('commit');
      return res;
    } catch (e) {
      db.exec('rollback');
      throw e;
    }
  };

  // Только создатель записи может отправить команду. Проверка и вставка под одной блокировкой SQLite.
  function reserveCommand({
    workerId,
    commandId,
    payloadHash,
    method,
    target,
    expiresAt,
    expectedStateVersion,
    expectedWorkerEpoch,
  }) {
    if (!workerId || !commandId) throw new HttpError(400, 'Нужны workerId и commandId');
    if (!METHODS.has(method)) throw new HttpError(400, `method — одно из: ${[...METHODS].join(', ')}`);
    if (!SHA256_RE.test(payloadHash ?? '')) throw new HttpError(400, 'payloadHash — sha256 hex (64 символа)');
    if (!Number.isInteger(expiresAt) || expiresAt <= 0) throw new HttpError(400, 'expiresAt — unix ms > 0');

    const now = Date.now();
    return tx(() => {
      const existing = selectRow.get(workerId, commandId);
      if (existing) {
        if (existing.payloadHash === payloadHash) return { created: false, row: rowToCommand(existing) };
        throw new HttpError(409, 'тот же id с другим payload');
      }
      insertRow.run(
        commandId,
        workerId,
        payloadHash,
        method,
        target ?? null,
        'accepted',
        null,
        null,
        null,
        now,
        expiresAt,
        expectedStateVersion ?? null,
        expectedWorkerEpoch ?? null,
        now,
        now,
      );
      return { created: true, row: rowToCommand(selectRow.get(workerId, commandId)) };
    });
  }
  return {
    reserveCommand,
    createCommand: (input) => reserveCommand(input).row,
    /** Получить команду по workerId+commandId или null. */
    getCommand(workerId, commandId) {
      return rowToCommand(selectRow.get(workerId, commandId));
    },

    /** Атомарно обновить состояние и связанные поля. state — одно из допустимых значений. */
    updateCommandState(workerId, commandId, { state, operationId, result, stateVersion } = {}) {
      if (!STATES.has(state)) throw new HttpError(400, `state — одно из: ${[...STATES].join(', ')}`);
      const now = Date.now();
      const resultText = result === undefined ? null : JSON.stringify(result);
      return tx(() => {
        updateState.run(state, operationId ?? null, resultText, stateVersion ?? null, now, workerId, commandId);
        // Поздний ответ или таймаут возвращает уже записанную финальную квитанцию.
        return rowToCommand(selectRow.get(workerId, commandId));
      });
    },

    /** Старые принятые команды без эпохи. Истечение срока не доказывает отсутствие эффекта у панели. */
    expireCommands(before) {
      if (!Number.isInteger(before) || before <= 0) throw new HttpError(400, 'before — unix ms > 0');
      return tx(() => markExpired.run(Date.now(), before));
    },

    /** Закрыть соединение с БД. */
    close() {
      db.close();
    },
  };
}

export { canonPayloadHash, STATES, METHODS };
