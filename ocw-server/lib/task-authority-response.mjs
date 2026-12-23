import { createHash, createPublicKey } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HttpError } from './util.mjs';
export const canonicalAuthorityJson = (x) =>
  Array.isArray(x)
    ? '[' + x.map(canonicalAuthorityJson).join(',') + ']'
    : x && typeof x === 'object'
      ? '{' +
        Object.keys(x)
          .sort()
          .map((k) => JSON.stringify(k) + ':' + canonicalAuthorityJson(x[k]))
          .join(',') +
        '}'
      : JSON.stringify(x);
export function verifyAuthorityResponse(result, { keys, hashField, hashes, taskId, kind, request }) {
  try {
    if (!result || Array.isArray(result) || Object.keys(result).sort().join(',') !== [...keys].sort().join(','))
      throw Error('shape');
    const der = Buffer.from(result.controllerSpkiDerBase64, 'base64'),
      key = createPublicKey({ key: der, type: 'spki', format: 'der' });
    if (
      key.asymmetricKeyType !== 'ed25519' ||
      key.export({ type: 'spki', format: 'der' }).toString('base64') !== result.controllerSpkiDerBase64
    )
      throw Error('key');
    const { [hashField]: digest, ...envelope } = result;
    if (
      result.schema !== 1 ||
      result.kind !== kind ||
      result.taskId !== taskId ||
      !isDeepStrictEqual(result.verifiedRequest, request) ||
      !Number.isSafeInteger(result.stateVersion) ||
      result.stateVersion < 1 ||
      !['controllerSpkiSha256', ...hashes, hashField].every(
        (k) => typeof result[k] === 'string' && /^[a-f0-9]{64}$/.test(result[k]),
      ) ||
      createHash('sha256').update(canonicalAuthorityJson(envelope)).digest('hex') !== digest ||
      createHash('sha256').update(der).digest('hex') !== result.controllerSpkiSha256
    )
      throw Error('binding');
    return result;
  } catch {
    throw new HttpError(409, 'Каноническая квитанция не подтверждена');
  }
}

export function verifyClosureReceiptStructure(result, { taskId, completionId, request }) {
  try {
    const exact = (value, keys) =>
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).sort().join(',') === [...keys].sort().join(',');
    const positive = (x) => Number.isSafeInteger(x) && x > 0;
    const uuid = (x) => typeof x === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x);
    if (result.kind === 'never-admitted') {
      if (
        request.profileId !== 'bounded-engineering-v1' ||
        !uuid(completionId) ||
        completionId !== request.invocation ||
        result.completionId !== completionId ||
        result.startReceipt !== null ||
        result.terminalReceipt !== null
      )
        throw Error('never-admitted');
      return;
    }
    const start = result.startReceipt;
    if (
      !uuid(completionId) ||
      result.completionId !== completionId ||
      !exact(start, [
        'schema',
        'state',
        'devId',
        'project',
        'queueId',
        'generation',
        'attempt',
        'claimIdentity',
        'holder',
        'committedRev',
      ]) ||
      start.schema !== 1 ||
      start.state !== 'current' ||
      start.holder !== 'ocworker' ||
      ![start.devId, start.generation, start.attempt, start.committedRev].every(positive) ||
      start.devId !== taskId ||
      !uuid(start.claimIdentity) ||
      start.claimIdentity !== request.claimIdentity ||
      typeof start.project !== 'string' ||
      !start.project ||
      start.project.length > 40 ||
      start.project !== request.project ||
      !uuid(start.queueId) ||
      start.queueId !== request.queueId ||
      start.generation !== request.generation ||
      start.attempt !== request.attempt ||
      start.committedRev !== request.expectedRev + 1
    )
      throw Error('start');
    const terminal = result.terminalReceipt;
    if (result.kind === 'unused') {
      if (terminal !== null || completionId !== request.invocation) throw Error('unused');
    } else if (result.kind === 'stopped') {
      if (terminal !== null) throw Error('stopped');
    } else if (
      result.kind !== 'terminal' ||
      !exact(terminal, ['schema', 'devId', 'completionId', 'intentDigest', 'committedRev', 'status', 'recordedAt']) ||
      terminal.schema !== 1 ||
      terminal.devId !== taskId ||
      !positive(terminal.devId) ||
      terminal.completionId !== completionId ||
      typeof terminal.intentDigest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(terminal.intentDigest) ||
      !positive(terminal.committedRev) ||
      terminal.committedRev <= start.committedRev ||
      !positive(terminal.recordedAt) ||
      !['review', 'todo'].includes(terminal.status)
    )
      throw Error('terminal');
  } catch {
    throw new HttpError(409, 'Каноническое завершение не подтверждено');
  }
}
