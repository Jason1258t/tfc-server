import { HttpError } from './util.mjs';

// Контроллер не получает ключ запуска. Учетная запись сайта и обычный worker не могут выполнять сверку.
export function isController(key, env = process.env) {
  return (
    !!env.OCW_RECONCILIATION_KEY_ID &&
    key?.id === env.OCW_RECONCILIATION_KEY_ID &&
    key.role === 'site' &&
    key.id !== env.OCW_ADMISSION_KEY_ID &&
    !key.exp
  );
}

const reads = new Map([
  ['reconciliation-fence', 'claimIdentity'],
  ['reconciliation-control', 'claimIdentity'],
  ['reconcile-receipt', 'completionId'],
]);
const writes = new Set([
  'reconciliation-evidence',
  'reconciliation-stop-evidence',
  'reconciliation-no-start',
  'reconciliation-report',
  'reconciliation-check-signed',
          'reconciliation-accepted-recovery',
  'reconciliation-arm',
  'reconciliation-revoke',
  'reconcile-attempt-ordered',
]);

export function reconciliationOperation(parts, method, query) {
  if (parts.length === 2 && parts[1] === 'reconciliation-capability') {
    if (method !== 'GET' || query.size) throw new HttpError(400, 'Неверный запрос возможностей');
    return { capability: true };
  }
  if (parts.length !== 3 || (!reads.has(parts[2]) && !writes.has(parts[2]))) return null;
  const action = parts[2];
  const field = reads.get(action);
  if (field) {
    if (method !== 'GET' || query.size !== 1 || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(query.get(field)))
      throw new HttpError(400, 'Неверный идентификатор сверки');
  } else if (method !== 'POST' || query.size) throw new HttpError(400, 'Неверный запрос сверки');
  return { ref: decodeURIComponent(parts[1]), action, method, suffix: field ? '?' + query.toString() : '' };
}
