import { setTimeout as delay } from 'node:timers/promises';

export function isEofError(error) {
  return [error, error?.cause].some(e => /\bEOF\b/i.test(e?.message ?? e) || e?.code === 'EOF');
}

export function isTransientNetworkError(error) {
  if (['BUDGET_BLOCKED', 'AGY_AUTH_REQUIRED'].includes(error?.code) || error?.name === 'AbortError') return false;
  return isEofError(error) || [error, error?.cause].some(e =>
    /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|TLS handshake/i.test(
      [e?.code, e?.message ?? e].join(' ')));
}

export function waitForRetry(attempt, signal, base = 900) {
  return delay(base * 2 ** attempt + Math.floor(Math.random() * 401), undefined, { signal: signal ?? undefined });
}
