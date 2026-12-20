/** Exact worker v1 envelope in; only typed, operator-readable fields out. */
import { HttpError } from './util.mjs';

const bad = (field) => new HttpError(400, `Некорректное поле ежедневной сводки: ${field}`);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_ZONE = /^[A-Za-z0-9_+./-]{1,100}$/;
const SAFE_LABEL = /^[a-z0-9_-]{1,40}$/;
const OUTCOMES = ['completed', 'caveat', 'failed', 'cancelled', 'unknown'];
const ACCEPTANCE = ['confirmed', 'manual-pending', 'not-recorded'];
const ACCEPTANCE_COUNTS = ['confirmed', 'manualPending', 'notRecorded'];
const SOURCES = ['workerStore', 'attemptResults', 'tracker'];
const MAX_ENTRIES = 200;

export function shape(value, required, optional = [], field) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))
  )
    throw bad(field);
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function counter(object, keys, field) {
  shape(object, keys, [], field);
  if (!keys.every((key) => count(object[key]))) throw bad(field);
  return keys.reduce((sum, key) => sum + object[key], 0);
}

export function validateDailyReport(report, key) {
  shape(
    report,
    [
      'schemaVersion',
      'reportKey',
      'date',
      'timeZone',
      'periodStart',
      'periodEnd',
      'generatedAt',
      'provenance',
      'totals',
      'entries',
      'truncated',
    ],
    [],
    'payload',
  );
  const { date, timeZone, periodStart, periodEnd, generatedAt, provenance, totals, entries } = report;
  if (
    report.schemaVersion !== '1' ||
    typeof date !== 'string' ||
    !DATE.test(date) ||
    typeof timeZone !== 'string' ||
    !TIME_ZONE.test(timeZone) ||
    report.reportKey !== key ||
    key !== `daily-worker-report:v1|${timeZone}|${date}`
  )
    throw bad('schemaVersion/reportKey');
  if (
    ![periodStart, periodEnd, generatedAt].every(count) ||
    periodStart >= periodEnd ||
    periodEnd - periodStart > 48 * 60 * 60 * 1000
  )
    throw bad('periodStart/periodEnd/generatedAt');
  let civilDate;
  try {
    civilDate = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    if (
      civilDate.format(periodStart) !== date ||
      civilDate.format(periodStart - 1) === date ||
      civilDate.format(periodEnd - 1) !== date ||
      civilDate.format(periodEnd) === date
    )
      throw bad('date');
  } catch {
    throw bad('date/timeZone');
  }
  shape(provenance, ['generatedAt', 'sources', 'coverage', 'workerVersion', 'revision'], [], 'provenance');
  const { sources, coverage, workerVersion, revision } = provenance;
  shape(sources, SOURCES, [], 'provenance.sources');
  shape(coverage, ['tasksRead', 'attemptsRead', 'sourceUnavailable'], [], 'provenance.coverage');
  const unavailable = SOURCES.filter((name) => sources[name] === 'unknown');
  if (
    provenance.generatedAt !== generatedAt ||
    !SOURCES.every((name) => ['ok', 'unknown'].includes(sources[name])) ||
    !count(coverage.tasksRead) ||
    !count(coverage.attemptsRead) ||
    !Array.isArray(coverage.sourceUnavailable) ||
    coverage.sourceUnavailable.length !== unavailable.length ||
    !unavailable.every((name) => coverage.sourceUnavailable.includes(name)) ||
    (workerVersion !== null && (typeof workerVersion !== 'string' || !/^[0-9A-Za-z.+_-]{1,40}$/.test(workerVersion))) ||
    (revision !== null && (typeof revision !== 'string' || !/^[a-f0-9]{7,64}$/.test(revision)))
  )
    throw bad('provenance');
  shape(totals, ['uniqueTasks', 'attempts', 'outcomes', 'acceptance'], [], 'totals');
  if (
    !count(totals.uniqueTasks) ||
    !count(totals.attempts) ||
    totals.uniqueTasks > totals.attempts ||
    counter(totals.outcomes, OUTCOMES, 'totals.outcomes') !== totals.attempts ||
    counter(totals.acceptance, ACCEPTANCE_COUNTS, 'totals.acceptance') !== totals.attempts
  )
    throw bad('totals');
  if (
    !Array.isArray(entries) ||
    entries.length > MAX_ENTRIES ||
    typeof report.truncated !== 'boolean' ||
    entries.length > totals.attempts ||
    report.truncated !== entries.length < totals.attempts
  )
    throw bad('entries');
  const ids = new Set();
  for (const entry of entries) {
    shape(entry, ['devId', 'attemptId', 'commit', 'outcome', 'reason', 'acceptance', 'finishedAt'], [], 'entries[]');
    if (
      !count(entry.devId) ||
      entry.devId === 0 ||
      typeof entry.attemptId !== 'string' ||
      !/^\d{1,16}#[1-9]\d{0,7}$/.test(entry.attemptId) ||
      !entry.attemptId.startsWith(`${entry.devId}#`) ||
      ids.has(entry.attemptId) ||
      entry.commit !== null ||
      !OUTCOMES.includes(entry.outcome) ||
      typeof entry.reason !== 'string' ||
      !SAFE_LABEL.test(entry.reason) ||
      !ACCEPTANCE.includes(entry.acceptance) ||
      !count(entry.finishedAt) ||
      entry.finishedAt < periodStart ||
      entry.finishedAt >= periodEnd
    )
      throw bad('entries[]');
    ids.add(entry.attemptId);
  }
  return report;
}

function outcomeFor(totals, incomplete) {
  if (totals.outcomes.failed > 0) return 'failed';
  if (!totals.attempts) return null;
  if (!incomplete && totals.outcomes.completed === totals.attempts) return 'passed';
  return 'unknown';
}

export function summarizeDailyReport(record) {
  const { payload, id, createdAt, links } = record;
  const { date, timeZone, periodStart, periodEnd, provenance, totals, entries, truncated } = payload;
  const missingData = provenance.coverage.sourceUnavailable.length > 0;
  const partial = truncated || missingData;
  const a = totals.acceptance;
  return {
    id,
    date,
    timeZone,
    periodStart,
    periodEnd,
    tasksCount: totals.uniqueTasks,
    attemptsCount: totals.attempts,
    outcome: outcomeFor(totals, missingData),
    acceptance: a.manualPending ? 'pending' : a.notRecorded || missingData ? 'unknown' : a.confirmed ? 'passed' : null,
    partial,
    missingData,
    devIds: [...new Set(entries.map((entry) => entry.devId))],
    evidenceIds: [...new Set(links)],
    createdAt,
  };
}

export function describeDailyReport(record, lookup) {
  const { devIds, evidenceIds, ...summary } = summarizeDailyReport(record);
  const attempts = record.payload.entries.map((entry) => ({
    id: entry.attemptId,
    taskId: entry.devId,
    outcome: entry.outcome === 'completed' ? 'passed' : entry.outcome === 'failed' ? 'failed' : 'unknown',
    createdAt: entry.finishedAt,
  }));
  const tasks = devIds.flatMap((id) => {
    const row = lookup(id);
    return row ? [{ id, title: row.title, status: row.status, area: row.area ?? null }] : [];
  });
  const evidence = evidenceIds.map((id) => ({ id, label: id, kind: 'dev-ref' }));
  const notes = [];
  if (summary.missingData)
    notes.push('Не все источники подтвердили данные; счётчики отражают только полученные записи.');
  if (record.payload.truncated) notes.push('Детали сокращены; счётчики включают все полученные попытки.');
  if (tasks.length !== devIds.length) notes.push('Часть записей задач недоступна в трекере.');
  return {
    ...summary,
    partial: summary.partial || tasks.length !== devIds.length,
    tasks,
    attempts,
    evidence,
    note: notes.join(' ') || null,
  };
}
