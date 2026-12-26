// The former Postgres functions. They run with full table access, so each one checks the caller itself.
import bcrypt from 'bcryptjs';
import { NOW, all, decode, encode, type Row } from './db';
import { DbError, type Env } from './types';

type Args = Record<string, unknown>;
type Handler = (env: Env, uid: string, args: Args) => Promise<unknown>;
type Spec = { args: Record<string, string>; run: Handler };

const notFound = (what: string) => new DbError(`${what} not found`, 'P0002');
const refused = () => new DbError('not authorized', '42501');
const raise = (message: string) => new DbError(message, 'P0001');
/** An argument is checked like the column of the same kind. */
const uuid = (value: unknown) => encode('id', value);
const first = async (env: Env, build: Parameters<typeof all>[1]) => (await all(env, build))[0] as Row | undefined;

async function claimMission(env: Env, uid: string, { p_mission_id }: Args) {
  const id = uuid(p_mission_id);
  // One statement, so two claimers cannot both take the last place (was `for update`).
  const claim = await first(env, (bind) => `insert into mission_claims (id, mission_id, claimer_id)
    select ${bind(crypto.randomUUID())}, m.id, ${bind(uid)} from missions m
    where m.id = ${bind(id)} and m.is_closed = 0 and (m.expires_at is null or m.expires_at >= ${NOW})
      and (m.capacity is null or (select count(*) from mission_claims c where c.mission_id = m.id and c.state <> 'released') < m.capacity)
    returning *`);
  if (claim) return claim;
  const mission = await first(env, (bind) => `select is_closed, expires_at from missions where id = ${bind(id)}`);
  if (!mission) throw notFound('mission');
  if (mission.is_closed) throw raise('mission is closed');
  if (mission.expires_at && new Date(mission.expires_at as string) < new Date()) throw raise('mission has expired');
  throw raise('mission is already full');
}

export const normalizeAnswer = (text: unknown) => String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

async function submitClaim(env: Env, uid: string, { p_claim_id, p_text }: Args) {
  const id = uuid(p_claim_id);
  const text = encode('text', p_text);
  const claim = await first(env, (bind) => `select * from mission_claims where id = ${bind(id)}`);
  if (!claim) throw notFound('claim');
  if (claim.claimer_id !== uid) throw refused();
  const mission = (await first(env, (bind) => `select id, verification_mode from missions where id = ${bind(claim.mission_id)}`))!;
  const mode = mission.verification_mode;
  if (mode === 'answer') {
    const expected = await first(env, (bind) => `select answer_norm from mission_answers where mission_id = ${bind(mission.id)}`);
    if (!expected || normalizeAnswer(text) !== expected.answer_norm) return { accepted: false, claim };
  }
  const done = mode === 'none' || mode === 'answer';
  const changed = await first(env, (bind) => `update mission_claims set state = ${bind(done ? 'done' : 'submitted')},
    done_at = ${done ? NOW : 'null'}, submission_note = ${bind(text)}, submitted_at = ${NOW}
    where id = ${bind(id)} and claimer_id = ${bind(uid)} returning *`);
  return { accepted: true, auto_approved: done, claim: changed };
}

async function missionReward(env: Env, uid: string, { p_mission_id }: Args) {
  const id = uuid(p_mission_id);
  const mission = await first(env, (bind) => `select creator_id, reward_kind, reward_threshold from missions where id = ${bind(id)}`);
  if (!mission) throw notFound('mission');
  if (mission.reward_kind === null) return { has_reward: false };
  const reward = await first(env, (bind) => `select body, closer_body from mission_rewards where mission_id = ${bind(id)}`);
  const done = await all(env, (bind) => `select c.claimer_id, p.display_name from mission_claims c join profiles p on p.id = c.claimer_id
    where c.mission_id = ${bind(id)} and c.state = 'done' order by c.done_at asc nulls last, c.id`);
  const threshold = mission.reward_threshold as number;
  const creator = mission.creator_id === uid;
  const didIt = done.some((row) => row.claimer_id === uid);
  const unlocked = done.length >= threshold;
  const closer = unlocked && done[threshold - 1]?.claimer_id === uid;
  return {
    has_reward: true,
    kind: mission.reward_kind,
    threshold,
    done_count: done.length,
    unlocked,
    you_did_it: didIt,
    you_closed_it: closer,
    roster: unlocked && (didIt || creator) ? done.map((row) => row.display_name) : [],
    body: (unlocked && didIt) || creator ? (reward?.body ?? '') : null,
    closer_body: closer || creator ? (reward?.closer_body ?? '') : null
  };
}

async function questShape(env: Env, uid: string, questId: unknown) {
  if (questId === null) return { steps: 0 };
  const steps = await all(env, (bind) => `select quest_step, quest_reveal from missions where quest_id = ${bind(questId)}`);
  if (!steps.length) return { steps: 0 };
  const reveal = steps.find((step) => step.quest_step === 1)?.quest_reveal ?? 'hint';
  const progress = await first(env, (bind) => `select count(*) as n from missions m join mission_claims c on c.mission_id = m.id
    where m.quest_id = ${bind(questId)} and c.claimer_id = ${bind(uid)} and c.state = 'done'`);
  return { steps: reveal === 'length' ? steps.length : null, reveal, has_more: true, your_progress: progress!.n };
}

async function questShapes(env: Env, uid: string, { p_quest_ids }: Args) {
  if (p_quest_ids === null) return {};
  if (!Array.isArray(p_quest_ids) || p_quest_ids.length > 500) throw new DbError('invalid input value', '22P02');
  const ids = p_quest_ids.map((id) => uuid(id) as string);
  return Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await questShape(env, uid, id)])));
}

async function isGm(env: Env, uid: string) {
  return Boolean(await first(env, (bind) => `select 1 as ok from gm_admins where user_id = ${bind(uid)}`));
}

const gmOnly = (run: Handler): Handler => async (env, uid, args) => {
  if (!(await isGm(env, uid))) throw refused();
  return run(env, uid, args);
};

async function hqOverview(env: Env) {
  const players = (await first(env, () => 'select count(*) as n from profiles'))!;
  const recent = await all(env, () => 'select display_name as name, created_at as at from profiles order by created_at desc limit 20');
  const missions = await all(env, () => 'select * from missions order by created_at desc');
  const states = await all(env, () => 'select mission_id, state, count(*) as n from mission_claims group by mission_id, state');
  const forced = await all(env, () => 'select quest_id, step from gm_quest_unlocks');
  const notices = await all(env, () => 'select id, body, active, created_at, expires_at from notices order by created_at desc');
  const activity = await all(env, () => `select mc.state, mc.claimed_at, mc.submitted_at, mc.done_at, mc.submission_note as note,
      m.title as mission, coalesce(p.display_name, 'anonymous') as who
    from mission_claims mc join missions m on m.id = mc.mission_id left join profiles p on p.id = mc.claimer_id
    order by max(mc.claimed_at, coalesce(mc.submitted_at, mc.claimed_at), coalesce(mc.done_at, mc.claimed_at)) desc limit 30`);
  const overviewColumns = ['id', 'title', 'is_closed', 'capacity_type', 'verification_mode', 'expires_at', 'quest_id', 'quest_step', 'reward_kind', 'reward_threshold'];
  const claimsOf = (id: unknown) => Object.fromEntries(states.filter((row) => row.mission_id === id).map((row) => [row.state as string, row.n as number]));
  const quests = new Map<unknown, Row[]>();
  for (const mission of missions.filter((row) => row.quest_id !== null).sort((a, b) => (a.quest_step as number) - (b.quest_step as number))) {
    quests.set(mission.quest_id, [...(quests.get(mission.quest_id) ?? []), {
      step: mission.quest_step,
      mission_id: mission.id,
      title: mission.title,
      done: claimsOf(mission.id).done ?? 0,
      forced: forced.some((unlock) => unlock.quest_id === mission.quest_id && (unlock.step as number) >= (mission.quest_step as number))
    }]);
  }
  return {
    players: { count: players.n, recent },
    missions: missions.map((mission) => ({ ...Object.fromEntries(overviewColumns.map((key) => [key, decode(mission)[key]])), claims: claimsOf(mission.id) })),
    quests: [...quests].map(([quest_id, steps]) => ({ quest_id, steps })),
    notices: notices.map(decode),
    activity
  };
}

async function gmElevate(env: Env, uid: string, { p_pass }: Args) {
  const pass = encode('text', p_pass) as string | null;
  // Brute-force protection: at most 20 tries per hour, for all callers together. One statement, so it cannot be raced.
  const attempt = await first(env, () => `insert into gm_attempts (attempted_at) select ${NOW}
    where (select count(*) from gm_attempts where attempted_at > strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour')) < 20
    returning 1 as ok`);
  if (!attempt) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return false;
  }
  const config = await first(env, () => 'select pass_hash from gm_config where id = 1');
  const ok = pass !== null && Boolean(config) && (await bcrypt.compare(pass, config!.pass_hash as string));
  if (ok) await all(env, (bind) => `insert into gm_admins (user_id) values (${bind(uid)}) on conflict do nothing`);
  return ok;
}

/** A GM write that returns nothing. */
const gmWrite = (args: Record<string, string>, build: (input: Args) => Parameters<typeof all>[1]): Spec => ({
  args,
  run: gmOnly(async (env, _uid, input) => {
    await all(env, build(input));
    return null;
  })
});

// release_expired_claims is not ported: the app never calls it, and it let any user release every claim.
const rpc: Record<string, Spec> = {
  claim_mission: { args: { p_mission_id: 'uuid' }, run: claimMission },
  submit_claim: { args: { p_claim_id: 'uuid', p_text: 'text' }, run: submitClaim },
  mission_reward: { args: { p_mission_id: 'uuid' }, run: missionReward },
  quest_shape: { args: { p_quest_id: 'uuid' }, run: (env, uid, { p_quest_id }) => questShape(env, uid, uuid(p_quest_id)) },
  quest_shapes: { args: { p_quest_ids: 'uuid[]' }, run: questShapes },
  hq_overview: { args: {}, run: gmOnly(hqOverview) },
  gm_elevate: { args: { p_pass: 'text' }, run: gmElevate },
  gm_approve_claim: gmWrite({ p_claim_id: 'uuid' }, ({ p_claim_id }) => (bind) =>
    `update mission_claims set state = 'done', done_at = ${NOW} where id = ${bind(uuid(p_claim_id))}`),
  gm_release_claim: gmWrite({ p_claim_id: 'uuid' }, ({ p_claim_id }) => (bind) =>
    `update mission_claims set state = 'released', released_at = ${NOW} where id = ${bind(uuid(p_claim_id))}`),
  gm_delete_mission: gmWrite({ p_mission_id: 'uuid' }, ({ p_mission_id }) => (bind) =>
    `delete from missions where id = ${bind(uuid(p_mission_id))}`),
  gm_set_mission_closed: gmWrite({ p_mission_id: 'uuid', p_closed: 'boolean' }, ({ p_mission_id, p_closed }) => (bind) =>
    `update missions set is_closed = ${bind(encode('is_closed', p_closed))}, updated_at = ${NOW} where id = ${bind(uuid(p_mission_id))}`),
  gm_force_advance: gmWrite({ p_quest_id: 'uuid', p_step: 'int' }, ({ p_quest_id, p_step }) => (bind) =>
    `insert into gm_quest_unlocks (quest_id, step) values (${bind(uuid(p_quest_id))}, ${bind(encode('step', p_step))}) on conflict do nothing`),
  gm_post_notice: gmWrite({ p_body: 'text', p_expires: 'timestamptz' }, ({ p_body, p_expires }) => {
    const body = String(encode('text', p_body) ?? '').trim();
    if (!body) throw raise('empty notice');
    return (bind) => `insert into notices (id, body, expires_at) values (${bind(crypto.randomUUID())}, ${bind(body)}, ${bind(encode('expires_at', p_expires))})`;
  }),
  gm_retire_notice: gmWrite({ p_id: 'uuid' }, ({ p_id }) => (bind) => `update notices set active = 0 where id = ${bind(uuid(p_id))}`)
};

export async function handleRpc(env: Env, uid: string, name: string, body: unknown) {
  const spec = Object.hasOwn(rpc, name) ? rpc[name] : undefined;
  if (!spec) throw new Error('Unknown RPC');
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid RPC arguments');
  const args = body as Args;
  const names = Object.keys(spec.args);
  if (Object.keys(args).some((key) => !names.includes(key)) || names.some((key) => !(key in args))) throw new Error('Invalid RPC arguments');
  return { data: await spec.run(env, uid, args) };
}
