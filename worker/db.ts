import { DbError, type Env } from './types';

export type Row = Record<string, unknown>;
/** Adds a value to the statement and returns its `?N` placeholder. */
export type Bind = (value: unknown) => string;

/** Builds one D1 statement. Numbered placeholders keep SQL fragments independent of their order. */
export function statement(env: Env, build: (bind: Bind) => string) {
  const params: unknown[] = [];
  const sql = build((value) => `?${params.push(value)}`);
  return env.DB.prepare(sql).bind(...params);
}

export async function all<T = Row>(env: Env, build: (bind: Bind) => string): Promise<T[]> {
  return (await statement(env, build).all<T>()).results;
}

/** SQLite form of Postgres now(); every stored time uses this format, so text comparison works. */
export const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;

const booleans = new Set(['is_closed', 'requires_presence', 'active']);
const integers = new Set(['capacity', 'reward_threshold', 'quest_step', 'step']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const invalid = () => new DbError('invalid input value', '22P02');

/** Does the input checks that Postgres column types did. */
export function encode(column: string, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (booleans.has(column)) {
    if (typeof value !== 'boolean') throw invalid();
    return value ? 1 : 0;
  }
  if (integers.has(column)) {
    if (!Number.isInteger(value)) throw invalid();
    return value;
  }
  if (typeof value !== 'string') throw invalid();
  if (column === 'id' || column.endsWith('_id')) {
    if (!uuid.test(value)) throw invalid();
    return value.toLowerCase();
  }
  if (column.endsWith('_at')) {
    const time = new Date(value);
    if (Number.isNaN(time.getTime())) throw invalid();
    return time.toISOString();
  }
  return value;
}

export function decode(row: Row): Row {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, booleans.has(key) && value !== null ? Boolean(value) : value]));
}
