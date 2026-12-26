// The former Postgres row level security policies. /api/q must not touch a table without them.
import { NOW, type Bind } from './db';

/** SQL for one column of the row under test: a stored column, or a proposed new value. */
export type Column = (name: string) => string;

type Policy = {
  /** Rows the caller may see; `row` is the table alias. */
  read: (row: string, uid: string, bind: Bind) => string;
  /** Rows the caller may change (old row), and what a row may become (new row). Absent: no writes. */
  write?: (column: Column, uid: string, bind: Bind) => string;
  insert?: boolean;
  delete?: boolean;
};

const ownsMission = (missionId: string, uid: string, bind: Bind) =>
  `exists (select 1 from missions om where om.id = ${missionId} and om.creator_id = ${bind(uid)})`;

/** quest_step_unlocked(): the previous step is done by the caller, or a GM forced it. */
const stepUnlocked = (row: string, uid: string, bind: Bind) =>
  `(exists (select 1 from missions prev join mission_claims pc on pc.mission_id = prev.id
     where prev.quest_id = ${row}.quest_id and prev.quest_step = ${row}.quest_step - 1 and pc.claimer_id = ${bind(uid)} and pc.state = 'done')
   or exists (select 1 from gm_quest_unlocks u where u.quest_id = ${row}.quest_id and u.step >= ${row}.quest_step))`;

const ownerOnly: Policy = {
  read: (row, uid, bind) => ownsMission(`${row}.mission_id`, uid, bind),
  write: (column, uid, bind) => ownsMission(column('mission_id'), uid, bind),
  insert: true,
  delete: true
};

export const policies: Record<string, Policy> = {
  profiles: {
    read: () => '1',
    write: (column, uid, bind) => `${column('id')} = ${bind(uid)}`,
    insert: true,
    delete: true
  },
  missions: {
    read: (row, uid, bind) =>
      `((${row}.visibility = 'public' or ${row}.creator_id = ${bind(uid)}) and (${row}.quest_step is null or ${row}.quest_step = 1
        or ${row}.creator_id = ${bind(uid)} or ${stepUnlocked(row, uid, bind)}))`,
    write: (column, uid, bind) => `${column('creator_id')} = ${bind(uid)}`,
    insert: true,
    delete: true
  },
  // Claims are made by claim_mission only: no insert or delete here.
  mission_claims: {
    read: () => '1',
    write: (column, uid, bind) => `(${column('claimer_id')} = ${bind(uid)} or ${ownsMission(column('mission_id'), uid, bind)})`
  },
  mission_rewards: ownerOnly,
  mission_answers: ownerOnly,
  notices: { read: (row) => `(${row}.active = 1 and (${row}.expires_at is null or ${row}.expires_at > ${NOW}))` }
};
