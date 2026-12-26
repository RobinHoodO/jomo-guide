// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

// A D1 stub: every statement gives no rows, or `fail` makes it throw.
const prepare = vi.fn();
const batch = vi.fn();
function stubDatabase(fail?: unknown) {
  const run = () => (fail ? Promise.reject(fail) : Promise.resolve({ results: [] }));
  prepare.mockImplementation(() => ({ bind: () => ({ all: run }) }));
  batch.mockImplementation(() => (fail ? Promise.reject(fail) : Promise.resolve([{ results: [] }, { results: [{ value: 1 }] }])));
}

import { fetch as workerFetch } from './index';
import { handleQuery } from './query';
import { signSession } from './session';
import type { Env } from './types';

function makeEnv(limiter?: RateLimit): Env {
  return {
    DB: { prepare, batch } as unknown as D1Database,
    SESSION_SECRET: 'test',
    ASSETS: { fetch: () => Promise.resolve(new Response('asset')) } as unknown as Fetcher,
    SESSION_LIMITER: limiter
  };
}

function createSession(env: Env, headers: Record<string, string> = {}) {
  return workerFetch(new Request('https://example.test/api/auth/session', { method: 'POST', headers }), env);
}

beforeEach(() => {
  prepare.mockReset();
  batch.mockReset();
  stubDatabase();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('anonymous session rate limit', () => {
  it('returns 429 and creates no user when the per-IP limit is hit', async () => {
    const limit = vi.fn().mockResolvedValue({ success: false });
    const response = await createSession(makeEnv({ limit }), { 'cf-connecting-ip': '203.0.113.7' });
    expect(response.status).toBe(429);
    expect(limit).toHaveBeenCalledWith({ key: '203.0.113.7' });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('creates a session when under the limit', async () => {
    const limit = vi.fn().mockResolvedValue({ success: true });
    const response = await createSession(makeEnv({ limit }), { 'cf-connecting-ip': '203.0.113.7' });
    expect(response.status).toBe(200);
    expect(batch).toHaveBeenCalledTimes(1);
  });

  it('does not rate limit re-issuing an existing valid session', async () => {
    const env = makeEnv({ limit: vi.fn().mockResolvedValue({ success: false }) });
    const now = Math.floor(Date.now() / 1000);
    const token = await signSession(env, { sub: crypto.randomUUID(), iat: now, exp: now + 3600 });
    const response = await createSession(env, { authorization: `Bearer ${token}`, 'cf-connecting-ip': '203.0.113.7' });
    expect(response.status).toBe(200);
    expect(prepare).not.toHaveBeenCalled();
  });
});

describe('database error handling', () => {
  async function failWith(cause: unknown) {
    stubDatabase(cause);
    const env = makeEnv();
    const now = Math.floor(Date.now() / 1000);
    const token = await signSession(env, { sub: crypto.randomUUID(), iat: now, exp: now + 3600 });
    const response = await workerFetch(new Request('https://example.test/api/q', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ table: 'missions', op: 'select', select: 'id', filters: [] })
    }), env);
    return { response, body: await response.json() as { error: { message: string; code?: string } } };
  }

  it('hides internals of unexpected database errors', async () => {
    const { response, body } = await failWith({ message: 'connection to 10.0.0.5:5432 refused for role app_owner', code: '08006' });
    expect(response.status).toBe(500);
    expect(body.error.message).toBe('Database request failed');
    expect(JSON.stringify(body)).not.toContain('10.0.0.5');
  });

  it('hides messages of errors without a code (driver or network failures)', async () => {
    const { body } = await failWith(new Error('fetch failed: ECONNRESET db.internal'));
    expect(body.error.message).toBe('Database request failed');
  });

  it('turns a D1 constraint message into the old code without column names', async () => {
    const { response, body } = await failWith(new Error('D1_ERROR: UNIQUE constraint failed: mission_claims.claimer_id: SQLITE_CONSTRAINT'));
    expect(response.status).toBe(400);
    expect(body.error).toEqual({ message: 'duplicate key value violates unique constraint', code: '23505' });
  });

  it.each(['P0001', '23505', '23503'])('keeps application error %s message', async (code) => {
    const { response, body } = await failWith({ message: 'mission is full', code });
    expect(response.status).toBe(400);
    expect(body.error).toEqual({ message: 'mission is full', code });
  });

  it('maps 22xxx input errors to a generic 400 and never logs the rejected input', async () => {
    const { response, body } = await failWith({ message: 'invalid input syntax for type uuid: "SECRET-INPUT"', code: '22P02' });
    expect(response.status).toBe(400);
    expect(body.error.message).toBe('Invalid request');
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('SECRET-INPUT');
  });

  it('maps 42501 to 403 not authorized', async () => {
    const { response, body } = await failWith({ message: 'permission denied for table x', code: '42501' });
    expect(response.status).toBe(403);
    expect(body.error.message).toBe('not authorized');
  });
});

describe('single without select', () => {
  it('does not return PGRST116 for an update with single but no select', async () => {
    const result = await handleQuery(makeEnv(), crypto.randomUUID(), {
      table: 'missions', op: 'update', filters: [{ col: 'id', val: crypto.randomUUID() }], values: { title: 'x' }, single: 'single'
    });
    expect(result).toEqual({ data: null });
  });

  it('does not return PGRST116 for a delete with single but no select', async () => {
    const result = await handleQuery(makeEnv(), crypto.randomUUID(), {
      table: 'missions', op: 'delete', filters: [{ col: 'id', val: crypto.randomUUID() }], single: 'single'
    });
    expect(result).toEqual({ data: null });
  });

  it('still enforces exactly one row when select is present', async () => {
    batch.mockResolvedValue([{ results: [] }, { results: [] }]);
    const result = await handleQuery(makeEnv(), crypto.randomUUID(), {
      table: 'missions', op: 'update', select: 'id', filters: [{ col: 'id', val: crypto.randomUUID() }], values: { title: 'x' }, single: 'single'
    });
    expect(result).toMatchObject({ error: { code: 'PGRST116' }, status: 406 });
  });
});
