export interface Env {
  DB: D1Database;
  SESSION_SECRET: string;
  ASSETS: Fetcher;
  /** Per-IP limiter for anonymous session creation (wrangler `ratelimits`). Optional so tests and local dev run without it. */
  SESSION_LIMITER?: RateLimit;
}

export type ApiError = { message: string; code?: string };

export function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
}

export function error(message: string, status = 400, code?: string) {
  return json({ error: { message, ...(code ? { code } : {}) } }, status);
}

/** An application error with a Postgres-style code, which the client already understands. */
export class DbError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
  }
}

// D1 reports constraints and STRICT type errors only as text.
const sqliteErrors: Array<[RegExp, string, string]> = [
  [/UNIQUE constraint failed/, '23505', 'duplicate key value violates unique constraint'],
  [/FOREIGN KEY constraint failed/, '23503', 'violates foreign key constraint'],
  [/CHECK constraint failed/, '23514', 'violates check constraint'],
  [/NOT NULL constraint failed/, '23502', 'violates not-null constraint'],
  [/cannot store \w+ value in/, '22P02', 'invalid input value']
];

export function databaseError(cause: unknown) {
  const value = cause && typeof cause === 'object' ? cause as { message?: unknown; code?: unknown } : {};
  let message = typeof value.message === 'string' ? value.message : undefined;
  let code = typeof value.code === 'string' ? value.code : undefined;
  if (!code && message?.includes('D1_ERROR')) {
    const known = sqliteErrors.find(([pattern]) => pattern.test(message!));
    if (known) [, code, message] = known;
  }
  if (code === '42501') return error('not authorized', 403, code);
  // Only our own errors (P0001, 23xxx constraints) are safe to show; anything else may leak internals.
  if (code && /^(P0001|23\d{3})$/.test(code) && message) return error(message, 400, code);
  // 22xxx = bad input value (e.g. malformed uuid): the caller's fault. The message may echo the input, so log the code only.
  if (code && /^22[0-9A-Z]{3}$/.test(code)) {
    console.error('database request failed', { code });
    return error('Invalid request', 400, code);
  }
  console.error('database request failed', { code, message });
  return error('Database request failed', 500);
}

export async function requestJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}
