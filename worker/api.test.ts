// @vitest-environment node
/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies differ per route */
// Runs against a real local D1. Each former row level security policy has a test that a forbidden read or write is refused.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { getPlatformProxy, type PlatformProxy } from 'wrangler';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetch as workerFetch } from './index';
import { burnerName } from './session';
import type { Env } from './types';

type User = { token: string; user_id: string };
type Body = { data?: any; error?: { message: string; code?: string } };

let proxy: PlatformProxy<{ DB: D1Database }>;
let env: Env;
let owner: User;
let other: User;
let third: User;

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const sql = (text: string, ...params: unknown[]) => env.DB.prepare(text).bind(...params).run<any>();

async function post(path: string, user: User | null, body?: unknown) {
  const response = await workerFetch(new Request(new URL(path, 'https://example.test'), {
    method: 'POST',
    headers: user ? { authorization: 'Bearer ' + user.token } : {},
    body: body === undefined ? undefined : JSON.stringify(body)
  }), env);
  return { status: response.status, ...(await response.json() as Body) };
}

const q = (user: User, table: string, op: string, extra: Record<string, unknown> = {}) =>
  post('/api/q', user, { table, op, filters: [], ...extra });
const rpc = (user: User, name: string, args: Record<string, unknown> = {}) => post('/api/rpc/' + name, user, args);
const at = (col: string, val: unknown) => ({ filters: [{ col, val }] });
const session = async () => await post('/api/auth/session', null) as unknown as User;

async function mission(user: User, values: Record<string, unknown> = {}) {
  const result = await q(user, 'missions', 'insert', { select: '*', single: 'single', values: { creator_id: user.user_id, title: 'm', ...values } });
  expect(result.error).toBeUndefined();
  return result.data as { id: string; updated_at: string; is_closed: boolean };
}
const claim = async (user: User, id: string) => (await rpc(user, 'claim_mission', { p_mission_id: id })).data as { id: string };
const stored = async (text: string, ...params: unknown[]) => (await sql(text, ...params)).results;

beforeAll(async () => {
  proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath: local('./wrangler.test.jsonc'), persist: false });
  env = { DB: proxy.env.DB, SESSION_SECRET: 'test', ASSETS: {} as Fetcher };
  const schema = readFileSync(local('../migrations/0001_init.sql'), 'utf8').replace(/^--.*$/gm, '');
  for (const text of schema.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) await sql(text);
  [owner, other, third] = [await session(), await session(), await session()];
}, 60_000);

afterAll(async () => proxy?.dispose());

describe('session', () => {
  it('creates users with burner names in sequence', async () => {
    const rows = await stored('select display_name from profiles where id in (?, ?)', owner.user_id, other.user_id);
    expect(rows.map((row) => row.display_name).sort()).toEqual([burnerName(0), burnerName(1)].sort());
    expect(burnerName(10_000)).toBe(burnerName(0) + ' 2');
  });
});

describe('missions_read', () => {
  it('hides hidden missions and locked quest steps from others, including through embeds', async () => {
    const hidden = await mission(owner, { visibility: 'hidden', title: 'secret' });
    const quest = crypto.randomUUID();
    const one = await mission(owner, { quest_id: quest, quest_step: 1 });
    const two = await mission(owner, { quest_id: quest, quest_step: 2 });
    const see = async (user: User, id: string) => (await q(user, 'missions', 'select', { select: 'id', ...at('id', id) })).data;

    expect(await see(other, hidden.id)).toEqual([]);
    expect(await see(owner, hidden.id)).toEqual([{ id: hidden.id }]);
    expect(await see(other, two.id)).toEqual([]);

    await claim(other, hidden.id);
    const embedded = await q(other, 'mission_claims', 'select', {
      select: 'id, claimer:profiles!mission_claims_claimer_id_fkey(display_name), mission:missions!mission_claims_mission_id_fkey(title, submission_prompt)',
      ...at('mission_id', hidden.id)
    });
    expect(embedded.data[0].mission).toBeNull();

    const first = await claim(other, one.id);
    await rpc(other, 'submit_claim', { p_claim_id: first.id, p_text: '' });
    expect(await see(other, two.id)).toHaveLength(1);
    expect(await see(third, two.id)).toEqual([]);
  });
});

describe('missions_insert_own, missions_modify_own, missions_delete_own', () => {
  it('refuses a mission in another name', async () => {
    const result = await q(other, 'missions', 'insert', { values: { creator_id: owner.user_id, title: 'forged' } });
    expect(result.status).toBe(403);
    expect(await stored("select 1 from missions where title = 'forged'")).toEqual([]);
  });

  it('keeps others from changing, taking over or deleting a mission', async () => {
    const own = await mission(owner, { title: 'mine' });
    expect((await q(other, 'missions', 'update', { select: 'id', values: { title: 'x' }, ...at('id', own.id) })).data).toEqual([]);
    expect((await q(other, 'missions', 'delete', { select: 'id', ...at('id', own.id) })).data).toEqual([]);
    expect((await q(other, 'missions', 'upsert', { onConflict: 'id', values: { id: own.id, creator_id: other.user_id, title: 'x' } })).status).toBe(403);
    expect((await q(owner, 'missions', 'update', { values: { creator_id: other.user_id }, ...at('id', own.id) })).status).toBe(403);
    expect(await stored('select title, creator_id from missions where id = ?', own.id)).toEqual([{ title: 'mine', creator_id: owner.user_id }]);
  });

  it('lets the owner update (touching updated_at) and delete', async () => {
    const own = await mission(owner);
    expect(own.is_closed).toBe(false);
    await sql("update missions set updated_at = '2000-01-01T00:00:00.000Z' where id = ?", own.id);
    const updated = await q(owner, 'missions', 'update', { select: '*', single: 'single', values: { is_closed: true }, ...at('id', own.id) });
    expect(updated.data.is_closed).toBe(true);
    expect(updated.data.updated_at > '2000-01-02').toBe(true);
    expect((await q(owner, 'missions', 'delete', { select: 'id', ...at('id', own.id) })).data).toEqual([{ id: own.id }]);
  });

  it('returns the board shape with creator and claims', async () => {
    const own = await mission(owner, { title: 'board' });
    await claim(other, own.id);
    const result = await q(third, 'missions', 'select', {
      select: 'id,title,creator:profiles!missions_creator_id_fkey(display_name),mission_claims(id,mission_id,claimer_id,state,claimed_at,done_at,released_at,submission_note,submitted_at,claimer:profiles!mission_claims_claimer_id_fkey(display_name))',
      order: { col: 'created_at', ascending: false }, limit: 200, ...at('id', own.id)
    });
    expect(result.data[0].creator.display_name).toBeTruthy();
    expect(result.data[0].mission_claims[0]).toMatchObject({ claimer_id: other.user_id, state: 'claimed', claimer: { display_name: expect.any(String) } });
  });
});

describe('profiles_read, profiles_write_own', () => {
  it('shows every name but lets a caller write only their own', async () => {
    expect((await q(other, 'profiles', 'select', { select: 'display_name', single: 'single', ...at('id', owner.user_id) })).data.display_name).toBeTruthy();
    expect((await q(other, 'profiles', 'upsert', { onConflict: 'id', values: { id: owner.user_id, display_name: 'hijack' } })).status).toBe(403);
    await q(other, 'profiles', 'update', { values: { display_name: 'hijack' }, ...at('id', owner.user_id) });
    await q(other, 'profiles', 'delete', at('id', owner.user_id));
    expect((await stored('select display_name from profiles where id = ?', owner.user_id))[0].display_name).not.toBe('hijack');
    expect((await q(other, 'profiles', 'upsert', { onConflict: 'id', values: { id: other.user_id, display_name: 'me' } })).status).toBe(200);
  });
});

describe('claims_read, claims_modify_own, claims_verify_by_creator', () => {
  it('allows reads for all, writes for the claimer and the mission creator only, and no insert or delete', async () => {
    const own = await mission(owner, { verification_mode: 'note' });
    const made = await claim(other, own.id);
    const state = async () => (await stored('select state, claimer_id from mission_claims where id = ?', made.id))[0];

    expect((await q(third, 'mission_claims', 'select', { select: 'id', ...at('id', made.id) })).data).toEqual([{ id: made.id }]);
    expect((await q(third, 'mission_claims', 'update', { select: 'id', values: { state: 'done' }, ...at('id', made.id) })).data).toEqual([]);
    expect((await q(other, 'mission_claims', 'update', { values: { claimer_id: third.user_id }, ...at('id', made.id) })).status).toBe(403);
    expect((await q(other, 'mission_claims', 'insert', { values: { mission_id: own.id, claimer_id: other.user_id } })).status).toBe(403);
    await q(other, 'mission_claims', 'delete', at('id', made.id));
    await q(owner, 'mission_claims', 'delete', at('id', made.id));
    expect(await state()).toEqual({ state: 'claimed', claimer_id: other.user_id });

    expect((await q(owner, 'mission_claims', 'update', { select: 'state', single: 'single', values: { state: 'done' }, ...at('id', made.id) })).data).toEqual({ state: 'done' });
    expect((await q(other, 'mission_claims', 'update', { select: 'state', single: 'single', values: { state: 'released' }, ...at('id', made.id) })).data).toEqual({ state: 'released' });
  });
});

describe.each([
  ['answers_owner_all', 'mission_answers', 'answer_norm'],
  ['rewards_owner_all', 'mission_rewards', 'body']
])('%s', (_policy, table, field) => {
  it('refuses every read and write by someone who did not create the mission', async () => {
    const own = await mission(owner);
    const upsert = (user: User, value: string) => q(user, table, 'upsert', { onConflict: 'mission_id', values: { mission_id: own.id, [field]: value } });
    const content = async () => (await stored('select ' + field + ' as v from ' + table + ' where mission_id = ?', own.id)).map((row) => row.v);

    expect((await q(other, table, 'insert', { values: { mission_id: own.id, [field]: 'x' } })).status).toBe(403);
    expect((await upsert(owner, 'right')).status).toBe(200);
    expect((await upsert(owner, 'righter')).status).toBe(200);
    expect((await upsert(other, 'x')).status).toBe(403);
    expect((await q(other, table, 'select', { select: field, ...at('mission_id', own.id) })).data).toEqual([]);
    await q(other, table, 'update', { values: { [field]: 'x' }, ...at('mission_id', own.id) });
    await q(other, table, 'delete', at('mission_id', own.id));
    const mine = await mission(other);
    expect((await q(owner, table, 'update', { values: { mission_id: mine.id }, ...at('mission_id', own.id) })).status).toBe(403);
    expect(await content()).toEqual(['righter']);
  });
});

describe('notices_read and tables without a policy', () => {
  it('shows only live notices and accepts no writes', async () => {
    await sql("insert into notices (id, body, active, expires_at) values (?, 'live', 1, null), (?, 'off', 0, null), (?, 'old', 1, '2000-01-01T00:00:00.000Z')", crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID());
    expect((await q(other, 'notices', 'select', { select: 'body' })).data).toEqual([{ body: 'live' }]);
    expect((await q(other, 'notices', 'insert', { values: { body: 'spam' } })).status).toBe(403);
    await q(other, 'notices', 'update', { values: { body: 'spam' } });
    await q(other, 'notices', 'delete');
    expect(await stored("select count(*) as n from notices where body <> 'spam'")).toEqual([{ n: 3 }]);
  });

  it.each(['gm_admins', 'gm_attempts', 'gm_config', 'gm_quest_unlocks', 'auth_users', 'counters'])('does not expose %s', async (table) => {
    expect((await q(other, table, 'select', { select: '*' })).error?.message).toBe('Unknown table or operation');
  });
});

describe('rpc', () => {
  it('enforces capacity, closed, expired and one claim per person', async () => {
    const one = await mission(owner, { capacity_type: 'exclusive', capacity: 1 });
    const results = await Promise.all([other, third].map((user) => rpc(user, 'claim_mission', { p_mission_id: one.id })));
    expect(results.map((result) => result.error?.message).filter(Boolean)).toEqual(['mission is already full']);
    const closed = await mission(owner, { is_closed: true });
    expect((await rpc(other, 'claim_mission', { p_mission_id: closed.id })).error?.message).toBe('mission is closed');
    const expired = await mission(owner, { expires_at: '2000-01-01T00:00:00Z' });
    expect((await rpc(other, 'claim_mission', { p_mission_id: expired.id })).error?.message).toBe('mission has expired');
    const open = await mission(owner);
    await claim(other, open.id);
    expect((await rpc(other, 'claim_mission', { p_mission_id: open.id })).error?.code).toBe('23505');
  });

  it('submits only your own claim and checks answers', async () => {
    const own = await mission(owner, { verification_mode: 'answer', submission_prompt: 'word?' });
    await q(owner, 'mission_answers', 'upsert', { onConflict: 'mission_id', values: { mission_id: own.id, answer_norm: 'two words' } });
    const made = await claim(other, own.id);
    expect((await rpc(third, 'submit_claim', { p_claim_id: made.id, p_text: 'two words' })).status).toBe(403);
    expect((await rpc(other, 'submit_claim', { p_claim_id: made.id, p_text: 'no' })).data.accepted).toBe(false);
    expect((await rpc(other, 'submit_claim', { p_claim_id: made.id, p_text: '  Two   WORDS ' })).data)
      .toMatchObject({ accepted: true, auto_approved: true, claim: { state: 'done' } });
  });

  it('reveals a reward only to those who earned it', async () => {
    const own = await mission(owner, { reward_kind: 'content', reward_threshold: 1 });
    await q(owner, 'mission_rewards', 'upsert', { onConflict: 'mission_id', values: { mission_id: own.id, body: 'prize', closer_body: 'last' } });
    const reward = async (user: User) => (await rpc(user, 'mission_reward', { p_mission_id: own.id })).data;
    const made = await claim(other, own.id);
    expect(await reward(other)).toMatchObject({ unlocked: false, body: null, closer_body: null, roster: [] });
    await rpc(other, 'submit_claim', { p_claim_id: made.id, p_text: '' });
    expect(await reward(other)).toMatchObject({ unlocked: true, you_closed_it: true, body: 'prize', closer_body: 'last' });
    expect(await reward(third)).toMatchObject({ body: null, closer_body: null, roster: [] });
  });

  it('refuses every GM function for a normal user', async () => {
    const id = (await mission(owner)).id;
    const calls: Array<[string, Record<string, unknown>]> = [
      ['hq_overview', {}], ['gm_approve_claim', { p_claim_id: id }], ['gm_release_claim', { p_claim_id: id }],
      ['gm_delete_mission', { p_mission_id: id }], ['gm_set_mission_closed', { p_mission_id: id, p_closed: true }],
      ['gm_force_advance', { p_quest_id: id, p_step: 2 }], ['gm_post_notice', { p_body: 'x', p_expires: null }], ['gm_retire_notice', { p_id: id }]
    ];
    for (const [name, args] of calls) expect((await rpc(other, name, args)).status, name).toBe(403);
    expect((await rpc(other, 'release_expired_claims', { p_max_age: '0' })).error?.message).toBe('Unknown RPC');
  });

  it('elevates a GM with the passphrase, and limits tries', async () => {
    await sql('insert into gm_config (id, pass_hash) values (1, ?)', await bcrypt.hash('open sesame', 4));
    expect((await rpc(third, 'gm_elevate', { p_pass: 'wrong' })).data).toBe(false);
    expect((await rpc(third, 'gm_elevate', { p_pass: 'open sesame' })).data).toBe(true);
    const quest = crypto.randomUUID();
    const own = await mission(owner, { quest_id: quest, quest_step: 1, quest_reveal: 'length' });
    await claim(other, own.id);
    expect((await rpc(third, 'gm_post_notice', { p_body: ' hello ', p_expires: null })).error).toBeUndefined();
    await rpc(third, 'gm_force_advance', { p_quest_id: quest, p_step: 2 });
    await rpc(third, 'gm_set_mission_closed', { p_mission_id: own.id, p_closed: true });
    const overview = (await rpc(third, 'hq_overview')).data;
    expect(overview.players.count).toBe(3);
    expect(overview.missions.find((row: any) => row.id === own.id)).toMatchObject({ is_closed: true, claims: { claimed: 1 } });
    expect(overview.quests.find((row: any) => row.quest_id === quest).steps[0]).toMatchObject({ step: 1, done: 0, forced: true });
    expect((await rpc(other, 'quest_shapes', { p_quest_ids: [quest] })).data[quest]).toEqual({ steps: 1, reveal: 'length', has_more: true, your_progress: 0 });

    for (let tries = 2; tries < 20; tries += 1) await sql('insert into gm_attempts default values');
    expect((await rpc(other, 'gm_elevate', { p_pass: 'open sesame' })).data).toBe(false);
  });
});

describe('input checks', () => {
  it('maps bad input and broken constraints like before', async () => {
    expect((await q(owner, 'missions', 'select', { select: 'id', ...at('id', 'nope') })).error).toEqual({ message: 'Invalid request', code: '22P02' });
    expect((await q(owner, 'missions', 'insert', { values: { creator_id: owner.user_id, title: ' ' } })).error?.code).toBe('23514');
    expect((await q(owner, 'missions', 'insert', { values: { creator_id: owner.user_id, title: 'g', grid_ref: 'a1' } })).error?.code).toBe('23514');
    expect((await q(owner, 'missions', 'insert', { values: { creator_id: owner.user_id, title: 't', capacity: '1' } })).status).toBe(400);
  });
});
