import { HttpError } from './util.mjs';
import { isDeepStrictEqual } from 'node:util';

const MAX_CALLS = 12;
const MAX_OUTPUT = 15000;
const sha = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const uuid = (v) => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const exact = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) && isDeepStrictEqual(Object.keys(v).sort(), [...keys].sort());
const deny = () => { throw new HttpError(409, 'Engineering cumulative retry budget held'); };
const counter = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max;

// The root provisioner's signed candidate binds the fresh origin proof digest.
// This validates arithmetic; it does not pretend Server observes physical model calls.
export function validEngineeringRetryBudget(v, generation) {
  return Boolean(
    exact(v, ['schema','priorGeneration','priorQueueId','closureSha256','proofSha256','usedCalls','outputReserved','remainingCalls','remainingOutputTokens']) &&
    v.schema === 1 && Number.isSafeInteger(generation) && generation > 1 && v.priorGeneration === generation - 1 &&
    uuid(v.priorQueueId) && sha(v.closureSha256) && sha(v.proofSha256) &&
    counter(v.usedCalls, MAX_CALLS) && counter(v.outputReserved, MAX_OUTPUT) &&
    v.remainingCalls === MAX_CALLS - v.usedCalls && v.remainingOutputTokens === MAX_OUTPUT - v.outputReserved &&
    (v.usedCalls === 0 ? v.outputReserved === 0 : v.outputReserved >= v.usedCalls) &&
    v.remainingCalls > 0 && v.remainingOutputTokens > 0
  );
}

// Rows originate exclusively in the append-only registration ledger. The caller
// re-reads the exact historically signed canonical closure, not caller text.
export function checkEngineeringRetryHistory(input, previousRows, verifyClosure) {
  const budget = input.retryBudget;
  if (budget !== undefined && !validEngineeringRetryBudget(budget, input.generation)) deny();
  if (!previousRows.length) {
    // Legacy static admissions lack dynamic registration proof. Do not invent
    // a charged retry from their tracker/status metadata.
    if (budget !== undefined) deny();
    return;
  }
  let previous;
  let usedCalls = 0;
  let outputReserved = 0;
  let needsProof = false;
  for (const row of previousRows) {
    if (
      row.task_id !== input.devId || row.task_ref !== input.taskRef || row.project !== input.project || row.attempt !== 1 ||
      !Number.isSafeInteger(row.generation) || row.generation >= input.generation || (previous && row.generation <= previous.generation) ||
      row.state !== 'released' || typeof row.release_json !== 'string'
    ) deny();
    const saved = JSON.parse(row.candidate), release = JSON.parse(row.release_json);
    if (saved.input?.generation !== row.generation || saved.input.queueId !== row.queue_id || saved.input.devId !== input.devId ||
      saved.request?.claimIdentity !== row.claim || saved.request?.invocation !== row.invocation ||
      release.admissionId !== row.admission_id || !['never-admitted','unused','stopped','terminal'].includes(release.kind) ||
      !uuid(release.completionId) || !sha(release.receiptSha256) || !sha(release.physicalReleaseSha256)) deny();
    const priorBudget = saved.input.retryBudget;
    if (priorBudget !== undefined) {
      if (!validEngineeringRetryBudget(priorBudget, row.generation) || priorBudget.usedCalls < usedCalls || priorBudget.outputReserved < outputReserved) deny();
      usedCalls = priorBudget.usedCalls;
      outputReserved = priorBudget.outputReserved;
      needsProof = true;
    }
    if (release.kind === 'stopped') needsProof = true;
    // A genuinely accepted terminal is not a retry. A subsequent user reopen
    // is a new piece of work; do not make a terminal receipt a retry permit.
    if (release.kind === 'terminal') { needsProof = false; usedCalls = 0; outputReserved = 0; }
    previous = { ...row, saved, release };
  }
  if (previous.release.kind === 'terminal') {
    if (budget !== undefined) deny();
    return;
  }
  if (budget === undefined) {
    if (needsProof) deny();
    return;
  }
  if (
    budget.priorGeneration !== previous.generation || budget.priorQueueId !== previous.queue_id ||
    budget.closureSha256 !== previous.release.receiptSha256 || budget.usedCalls < usedCalls || budget.outputReserved < outputReserved ||
    // No dispatch can consume extra physical calls. If the preceding budget
    // was already recorded on this generation, carry it exactly.
    (previous.release.kind !== 'stopped' && previous.saved.input.retryBudget !== undefined &&
      (budget.usedCalls !== usedCalls || budget.outputReserved !== outputReserved)) ||
    (previous.release.kind !== 'stopped' && !needsProof && (budget.usedCalls !== 0 || budget.outputReserved !== 0))
  ) deny();
  if (verifyClosure(previous) !== budget.closureSha256) deny();
}
