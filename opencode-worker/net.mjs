/**
 * Сетевые ошибки worker: операция, безопасный адрес, HTTP-статус, код причины и длительность.
 * Адрес без учётных данных и query: токены прокси и провайдера в журнал не попадают.
 */

/** Адрес без учётных данных, query и фрагмента — в журнал, отчёт и диагностику. */
export function safeEndpoint(url) {
  if (!url) return '';
  try {
    const parsed = new URL(String(url));
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return '';
  }
}

/** Код причины сетевой ошибки (ECONNREFUSED, ENOTFOUND, CERT_HAS_EXPIRED): fetch прячет его в cause. */
export function causeCode(error) {
  const seen = new Set();
  let current = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    if (typeof current.code === 'string' && current.code) return current.code;
    current = current.cause;
  }
  return null;
}

/** Текст причины: у fetch это «fetch failed», у тела — сообщение провайдера. */
export function causeMessage(error) {
  const parts = [];
  const seen = new Set();
  let current = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    if (typeof current.message === 'string' && current.message.trim()) parts.push(current.message.trim());
    current = current.cause;
  }
  return [...new Set(parts)].join(' → ');
}

/** HTTP-статус из ошибки: у провайдера он в statusCode или data.statusCode. */
export function errorStatus(error) {
  const candidates = [error?.status, error?.statusCode, error?.data?.statusCode, error?.response?.status];
  for (const value of candidates) {
    const number = Number(value);
    if (Number.isFinite(number) && number >= 100 && number <= 599) return number;
  }
  return null;
}

/**
 * Структурированная сетевая ошибка: операция, безопасный endpoint, HTTP-статус, код причины, длительность.
 * Один и тот же вид ошибки выглядит одинаково в журнале, в отчёте и в диагностике.
 */
export function networkFailure({
  operation,
  url = '',
  error = null,
  status = null,
  durationMs = null,
  at = Date.now(),
} = {}) {
  return {
    operation: String(operation ?? 'network'),
    endpoint: safeEndpoint(url),
    status: Number.isFinite(Number(status)) ? Number(status) : errorStatus(error),
    cause: { code: causeCode(error), message: causeMessage(error) },
    durationMs: Number.isFinite(Number(durationMs)) ? Math.round(Number(durationMs)) : null,
    at,
  };
}

/** Одна строка для журнала: операция, адрес, статус, код причины. */
export function failureText(failure) {
  if (!failure) return '';
  const parts = [failure.operation];
  if (failure.endpoint) parts.push(failure.endpoint);
  if (failure.status) parts.push(`HTTP ${failure.status}`);
  if (failure.cause?.code) parts.push(failure.cause.code);
  if (failure.cause?.message) parts.push(failure.cause.message);
  return parts.filter(Boolean).join(' · ');
}

/** Сеть или провайдер, а не логика агента: по такой ошибке повтор безопасен. */
export function isNetworkFailure(failure) {
  if (!failure) return false;
  if (failure.status && failure.status >= 500) return true;
  if (failure.status === 429) return true;
  const code = failure.cause?.code ?? '';
  if (/^(E[A-Z]+|CERT_|UNABLE_TO_VERIFY)/.test(code)) return true;
  return /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|socket hang up|network/i.test(
    failure.cause?.message ?? '',
  );
}
