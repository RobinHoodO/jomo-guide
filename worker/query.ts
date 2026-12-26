import { NOW, all, decode, encode, statement, type Bind, type Row } from './db';
import { policies, type Column } from './policy';
import { DbError, type Env } from './types';

type Operation = 'select' | 'insert' | 'update' | 'upsert' | 'delete';
type Query = {
  table: string;
  op: Operation;
  select?: string;
  values?: Record<string, unknown>;
  filters: Array<{ col: string; val: unknown }>;
  order?: { col: string; ascending?: boolean };
  limit?: number;
  onConflict?: string;
  single?: 'single' | 'maybeSingle';
};

const columns: Record<string, readonly string[]> = {
  profiles: ['id', 'display_name', 'created_at'],
  missions: ['id', 'creator_id', 'title', 'description', 'capacity_type', 'capacity', 'grid_ref', 'requires_presence', 'verification_mode', 'submission_prompt', 'visibility', 'is_closed', 'expires_at', 'reward_kind', 'reward_threshold', 'quest_id', 'quest_step', 'quest_reveal', 'created_at', 'updated_at'],
  mission_claims: ['id', 'mission_id', 'claimer_id', 'state', 'claimed_at', 'done_at', 'released_at', 'submission_note', 'submitted_at'],
  mission_rewards: ['mission_id', 'body', 'closer_body'],
  mission_answers: ['mission_id', 'answer_norm'],
  notices: ['id', 'body', 'active', 'created_at', 'expires_at']
};

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const quote = (identifier: string) => `"${identifier}"`;
const knownColumn = (table: string, column: string) => columns[table]?.includes(column) ?? false;

function bad(message: string): never {
  throw new Error(message);
}

function queryFrom(value: unknown): Query {
  if (!isRecord(value) || typeof value.table !== 'string' || typeof value.op !== 'string' || !Array.isArray(value.filters)) bad('Invalid query');
  const table = value.table as string;
  const op = value.op as string;
  if (!Object.hasOwn(columns, table) || !['select', 'insert', 'update', 'upsert', 'delete'].includes(op)) bad('Unknown table or operation');
  const filters = value.filters.map((filter) => {
    if (!isRecord(filter) || typeof filter.col !== 'string' || !knownColumn(table, filter.col) || !('val' in filter)) bad('Unknown filter column');
    return { col: filter.col, val: filter.val };
  });
  if (value.values !== undefined && !isRecord(value.values)) bad('Invalid values');
  if (isRecord(value.values) && Object.keys(value.values).some((column) => !knownColumn(table, column))) bad('Unknown value column');
  if (value.order !== undefined && (!isRecord(value.order) || typeof value.order.col !== 'string' || !knownColumn(table, value.order.col))) bad('Unknown order column');
  if (value.limit !== undefined && (!Number.isInteger(value.limit) || (value.limit as number) < 1 || (value.limit as number) > 500)) bad('Invalid limit');
  if (value.onConflict !== undefined && (typeof value.onConflict !== 'string' || value.onConflict.split(',').some((column) => !knownColumn(table, column.trim())))) bad('Unknown conflict column');
  if (value.single !== undefined && value.single !== 'single' && value.single !== 'maybeSingle') bad('Invalid single mode');
  return { table, op: op as Operation, select: typeof value.select === 'string' ? value.select : undefined, values: value.values as Record<string, unknown> | undefined, filters, order: value.order as Query['order'], limit: value.limit as number | undefined, onConflict: value.onConflict as string | undefined, single: value.single as Query['single'] };
}

function checkSelect(query: Query) {
  const select = query.select;
  if (!select || select === '*') return;
  const allowedEmbeds = query.table === 'missions'
    ? ['creator:profiles!missions_creator_id_fkey(display_name)', 'mission_claims(id,mission_id,claimer_id,state,claimed_at,done_at,released_at,submission_note,submitted_at,claimer:profiles!mission_claims_claimer_id_fkey(display_name))']
    : query.table === 'mission_claims'
      ? ['claimer:profiles!mission_claims_claimer_id_fkey(display_name)', 'mission:missions!mission_claims_mission_id_fkey(title, submission_prompt)']
      : [];
  let remaining = select;
  for (const embed of allowedEmbeds) remaining = remaining.replace(embed, '');
  const topLevel = remaining.split(',').map((part) => part.trim()).filter(Boolean);
  if (topLevel.some((column) => !knownColumn(query.table, column))) bad('Unknown selected column');
  const hasEmbedSyntax = /[():!]/.test(select);
  if (hasEmbedSyntax && !allowedEmbeds.some((embed) => select.includes(embed))) bad('Unknown relationship');
}

function selectedColumns(table: string, select: string | undefined) {
  if (!select || select === '*') return [...columns[table]];
  let remaining = select;
  const embeds = [
    'creator:profiles!missions_creator_id_fkey(display_name)',
    'mission_claims(id,mission_id,claimer_id,state,claimed_at,done_at,released_at,submission_note,submitted_at,claimer:profiles!mission_claims_claimer_id_fkey(display_name))',
    'claimer:profiles!mission_claims_claimer_id_fkey(display_name)',
    'mission:missions!mission_claims_mission_id_fkey(title, submission_prompt)'
  ];
  for (const embed of embeds) remaining = remaining.replace(embed, '');
  return remaining.split(',').map((part) => part.trim()).filter(Boolean);
}

const pick = (row: Row, fields: readonly string[]) => Object.fromEntries(fields.map((field) => [field, row[field]]));
const inList = (column: string, values: unknown[], bind: Bind) => `${column} in (select value from json_each(${bind(JSON.stringify(values))}))`;

async function namesById(env: Env, ids: unknown[]) {
  const rows = await all(env, (bind) => `select id, display_name from profiles where ${inList('id', ids, bind)}`);
  return new Map(rows.map((row) => [row.id, { display_name: row.display_name }]));
}

/** Projects the selected columns and adds the PostgREST-shaped embeds. */
async function shape(env: Env, uid: string, table: string, select: string, rows: Row[]) {
  const result = rows.map((row) => pick(decode(row), selectedColumns(table, select)));
  if (!rows.length) return result;
  if (table === 'missions' && select.includes('creator:profiles!missions_creator_id_fkey')) {
    const names = await namesById(env, rows.map((row) => row.creator_id));
    rows.forEach((row, index) => { result[index].creator = names.get(row.creator_id) ?? null; });
  }
  if (table === 'missions' && select.includes('mission_claims(')) {
    const claims = await all(env, (bind) => `select * from mission_claims where ${inList('mission_id', rows.map((row) => row.id), bind)}`);
    const names = await namesById(env, claims.map((claim) => claim.claimer_id));
    rows.forEach((row, index) => {
      result[index].mission_claims = claims.filter((claim) => claim.mission_id === row.id)
        .map((claim) => ({ ...pick(claim, columns.mission_claims), claimer: names.get(claim.claimer_id) ?? null }));
    });
  }
  if (table === 'mission_claims' && select.includes('claimer:profiles!mission_claims_claimer_id_fkey')) {
    const names = await namesById(env, rows.map((row) => row.claimer_id));
    rows.forEach((row, index) => { result[index].claimer = names.get(row.claimer_id) ?? null; });
  }
  if (table === 'mission_claims' && select.includes('mission:missions!mission_claims_mission_id_fkey')) {
    const missions = await all(env, (bind) => `select t.id, t.title, t.submission_prompt from missions t
      where ${inList('t.id', rows.map((row) => row.mission_id), bind)} and ${policies.missions.read('t', uid, bind)}`);
    const byId = new Map(missions.map((mission) => [mission.id, { title: mission.title, submission_prompt: mission.submission_prompt }]));
    rows.forEach((row, index) => { result[index].mission = byId.get(row.mission_id) ?? null; });
  }
  return result;
}

const forbidden = () => new DbError('new row violates access policy', '42501');

async function run(env: Env, uid: string, query: Query): Promise<Row[]> {
  const { table, op } = query;
  const policy = policies[table];
  const stored: Column = (name) => `t.${quote(name)}`;
  const filtered = (bind: Bind) => query.filters.map((filter) => ` and t.${quote(filter.col)} is ${bind(encode(filter.col, filter.val))}`).join('');
  /** Existing rows this update or delete may touch. */
  const target = (bind: Bind) => `${policy.read('t', uid, bind)} and ${policy.write!(stored, uid, bind)}${filtered(bind)}`;

  if (op === 'select') {
    return all(env, (bind) => {
      const order = query.order ? ` order by t.${quote(query.order.col)} ${query.order.ascending === false ? 'desc nulls first' : 'asc nulls last'}` : '';
      return `select * from ${quote(table)} t where ${policy.read('t', uid, bind)}${filtered(bind)}${order}${query.limit ? ` limit ${query.limit}` : ''}`;
    });
  }
  if (op !== 'delete' && (!query.values || Object.keys(query.values).length === 0)) bad('Invalid values');
  if ((op === 'insert' || op === 'upsert') && query.filters.length) bad('Filters are not supported for inserts');
  if (op === 'delete') {
    if (!policy.delete) return [];
    return all(env, (bind) => `delete from ${quote(table)} as t where ${target(bind)} returning *`);
  }

  const values: Row = Object.fromEntries(Object.entries(query.values!).map(([key, value]) => [key, encode(key, value)]));
  // Former trigger missions_touch.
  const touch = table === 'missions' ? [`"updated_at" = ${NOW}`] : [];

  if (op === 'update') {
    if (!policy.write) return [];
    const keys = Object.keys(values).filter((key) => !(table === 'missions' && key === 'updated_at'));
    // A row the caller may change must not become a row they may not write.
    const escapes = (bind: Bind) => `select 1 as hit from ${quote(table)} t where ${target(bind)}
      and not coalesce(${policy.write!((name) => (name in values ? bind(values[name]) : stored(name)), uid, bind)}, 0)`;
    const [probe, changed] = await env.DB.batch<Row>([
      statement(env, (bind) => `${escapes(bind)} limit 1`),
      statement(env, (bind) => {
        const set = [...keys.map((key) => `${quote(key)} = ${bind(values[key])}`), ...touch].join(', ');
        return `update ${quote(table)} as t set ${set} where ${target(bind)} and not exists (${escapes(bind)}) returning *`;
      })
    ]);
    if (probe.results.length) throw forbidden();
    return changed.results;
  }

  if (!policy.insert || !policy.write) throw forbidden();
  if (table === 'missions' && !('id' in values)) values.id = crypto.randomUUID();
  const keys = Object.keys(values);
  const conflict = op === 'upsert' ? (query.onConflict ?? bad('onConflict is required for upsert')).split(',').map((column) => column.trim()) : [];
  const updateKeys = keys.filter((key) => !conflict.includes(key) && !(key === 'id' && !(key in query.values!)));
  const allowed = (bind: Bind) => policy.write!((name) => bind(values[name] ?? null), uid, bind);
  const rows = await all(env, (bind) => {
    let sql = `insert into ${quote(table)} as t (${keys.map(quote).join(', ')}) select ${keys.map((key) => bind(values[key])).join(', ')} where ${allowed(bind)}`;
    if (op === 'upsert') {
      const set = updateKeys.filter((key) => !(table === 'missions' && key === 'updated_at')).map((key) => `${quote(key)} = excluded.${quote(key)}`);
      sql += ` on conflict (${conflict.map(quote).join(', ')}) do `;
      sql += set.length ? `update set ${[...set, ...touch].join(', ')} where ${policy.write!(stored, uid, bind)}` : 'nothing';
    }
    return `${sql} returning *`;
  });
  // No row back means refused, except when "do nothing" skipped an existing row.
  if (!rows.length && (op === 'insert' || updateKeys.length || !(await all(env, (bind) => `select 1 as ok where ${allowed(bind)}`)).length)) throw forbidden();
  return rows;
}

export async function handleQuery(env: Env, uid: string, body: unknown) {
  const query = queryFrom(body);
  checkSelect(query);
  const rows = await run(env, uid, query);
  if (!query.select) return { data: null };
  const data = await shape(env, uid, query.table, query.select, rows);
  const several = { error: { message: 'JSON object requested, multiple (or no) rows returned', code: 'PGRST116' }, status: 406 };
  if (query.single === 'single' && data.length !== 1) return several;
  if (query.single === 'maybeSingle') return data.length > 1 ? several : { data: data[0] ?? null };
  return { data: query.single === 'single' ? data[0] : data };
}
