import { createHash } from 'node:crypto';
import { admissionDigest } from './task-admission.mjs';
import { readAuthorityConsumeReceipt, canonicalReceiptJson } from './authority-consume-receipt.mjs';
import { engineeringProfile, validEngineeringScope } from './engineering-scope.mjs';
import { HttpError } from './util.mjs';
const keys = [
  'queueId',
  'generation',
  'attempt',
  'project',
  'expectedRev',
  'claimIdentity',
  'executorId',
  'profileId',
  'branch',
  'invocation',
];
const uuid = (x) => typeof x === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x);
export function validateAuthorityRequest(body) {
  if (!body || Object.keys(body).sort().join(',') !== 'request,schema' || body.schema !== 1)
    throw new HttpError(400, 'Неверный запрос проверки квитанции');
  const r = body.request;
  if (
    !r ||
    Array.isArray(r) ||
    !(r.profileId === engineeringProfile ? [[...keys, 'note', 'engineeringScope']] : [keys, [...keys, 'note']]).some(
      (shape) => Object.keys(r).sort().join(',') === [...shape].sort().join(','),
    ) ||
    ![r.queueId, r.claimIdentity, r.invocation].every(uuid) ||
    ![r.generation, r.attempt, r.expectedRev].every((x) => Number.isSafeInteger(x) && x > 0) ||
    typeof r.project !== 'string' ||
    !r.project ||
    r.project.length > 40 ||
    !['main', 'freellmapi'].includes(r.executorId) ||
    typeof r.profileId !== 'string' ||
    !/^[a-z][a-z0-9-]{0,47}$/.test(r.profileId) ||
    typeof r.branch !== 'string' ||
    r.branch.length > 120 ||
    (r.profileId === engineeringProfile &&
      !validEngineeringScope(r.engineeringScope, r, Number(r.branch.split('/')[2]?.split('-')[0]))) ||
    ('note' in r && (typeof r.note !== 'string' || r.note.length > 2400))
  )
    throw new HttpError(400, 'Неверная неизменяемая привязка запуска');
  return r;
}
export function verifiedConsumeReceipt(db, id, body, principal) {
  const r = validateAuthorityRequest(body);
  db.exec('savepoint verified_consume_read');
  try {
    const receipt = readAuthorityConsumeReceipt(db, id, r.claimIdentity, r.invocation, principal);
    const owner = 'pair:' + createHash('sha256').update(JSON.stringify(receipt.historicalScope)).digest('hex');
    if (admissionDigest(id, r, { exclusive: true, pairOwner: owner }) !== receipt.admissionDigest)
      throw new HttpError(409, 'Запрос не соответствует принятому допуску');
    const result = {
      schema: 1,
      kind: 'consumed',
      taskId: receipt.startReceipt.devId,
      verifiedRequest: { ...r },
      stateVersion: receipt.stateVersion,
      controllerSpkiDerBase64: receipt.controllerSpkiDerBase64,
      controllerSpkiSha256: receipt.controllerSpkiSha256,
      canonicalProofSha256: receipt.pairProofSha256,
      canonicalReceiptSha256: receipt.receiptSha256,
    };
    return {
      ...result,
      verifiedReceiptSha256: createHash('sha256').update(canonicalReceiptJson(result)).digest('hex'),
    };
  } finally {
    db.exec('release verified_consume_read');
  }
}
