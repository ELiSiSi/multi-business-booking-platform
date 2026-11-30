const REDIS_CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'NR_CLOSED',
]);

export function isRedisUnavailableError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }

  const candidate = error as {
    code?: unknown;
    name?: unknown;
    message?: unknown;
  };

  if (
    typeof candidate.code === 'string' &&
    REDIS_CONNECTION_ERROR_CODES.has(candidate.code)
  ) {
    return true;
  }

  if (candidate.name === 'MaxRetriesPerRequestError') {
    return true;
  }

  return (
    typeof candidate.message === 'string' &&
    /max retries per request|command timed out|command timeout|stream is(?:n't| not) writeable|connection is closed|connection closed/i.test(
      candidate.message,
    )
  );
}
