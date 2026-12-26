-- D1 copy of the Neon schema. Access rules (old RLS) live in worker/policy.ts.
-- uuid/enum/time are TEXT (time = ISO 8601 with milliseconds), bool is 0/1.
CREATE TABLE auth_users (
  id TEXT PRIMARY KEY NOT NULL,
  created_at TEXT,
  last_sign_in_at TEXT,
  is_anonymous INTEGER NOT NULL DEFAULT 1
) STRICT;

CREATE TABLE counters (
  name TEXT PRIMARY KEY NOT NULL,
  value INTEGER NOT NULL
) STRICT;
INSERT INTO counters (name, value) VALUES ('burner_name', 0);

CREATE TABLE profiles (
  id TEXT PRIMARY KEY NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL DEFAULT 'Anonymous burner' CHECK (length(trim(display_name)) BETWEEN 1 AND 40),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE TABLE missions (
  id TEXT PRIMARY KEY NOT NULL,
  creator_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 140),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 4000),
  capacity_type TEXT NOT NULL DEFAULT 'open' CHECK (capacity_type IN ('open','limited','exclusive')),
  capacity INTEGER CHECK (capacity IS NULL OR capacity >= 1),
  grid_ref TEXT CHECK (grid_ref IS NULL OR grid_ref GLOB '[A-Z][0-9]' OR grid_ref GLOB '[A-Z][0-9][0-9]'
    OR grid_ref GLOB '[A-Z][A-Z][0-9]' OR grid_ref GLOB '[A-Z][A-Z][0-9][0-9]'),
  visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public','hidden')),
  is_closed INTEGER NOT NULL DEFAULT 0 CHECK (is_closed IN (0,1)),
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  requires_presence INTEGER NOT NULL DEFAULT 0 CHECK (requires_presence IN (0,1)),
  reward_kind TEXT CHECK (reward_kind IN ('content','clue','roster','handover')),
  reward_threshold INTEGER,
  quest_id TEXT,
  quest_step INTEGER,
  quest_reveal TEXT CHECK (quest_reveal IN ('hint','length')),
  verification_mode TEXT NOT NULL DEFAULT 'none' CHECK (verification_mode IN ('none','note','prompt','answer')),
  submission_prompt TEXT,
  CONSTRAINT capacity_matches_type CHECK ((capacity_type = 'open' AND capacity IS NULL)
    OR (capacity_type = 'exclusive' AND capacity = 1) OR (capacity_type = 'limited' AND capacity >= 1)),
  CONSTRAINT missions_quest_shape_check CHECK ((quest_id IS NULL AND quest_step IS NULL) OR (quest_id IS NOT NULL AND quest_step >= 1)),
  CONSTRAINT missions_reward_threshold_check CHECK ((reward_kind IS NULL AND reward_threshold IS NULL) OR (reward_kind IS NOT NULL AND reward_threshold >= 1)),
  CONSTRAINT missions_submission_prompt_check CHECK (verification_mode IN ('none','note')
    OR (submission_prompt IS NOT NULL AND length(trim(submission_prompt)) > 0))
) STRICT;
CREATE INDEX missions_browse ON missions (visibility, is_closed, created_at DESC);
CREATE INDEX missions_quest_id_idx ON missions (quest_id) WHERE quest_id IS NOT NULL;
CREATE UNIQUE INDEX missions_quest_step_unique ON missions (quest_id, quest_step) WHERE quest_id IS NOT NULL;

CREATE TABLE mission_claims (
  id TEXT PRIMARY KEY NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  claimer_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  state TEXT NOT NULL DEFAULT 'claimed' CHECK (state IN ('claimed','done','released','submitted')),
  claimed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  done_at TEXT,
  released_at TEXT,
  submission_note TEXT,
  submitted_at TEXT
) STRICT;
CREATE INDEX mission_claims_by_mission ON mission_claims (mission_id);
CREATE UNIQUE INDEX mission_claims_one_active ON mission_claims (mission_id, claimer_id) WHERE state <> 'released';

CREATE TABLE mission_rewards (
  mission_id TEXT PRIMARY KEY NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  body TEXT NOT NULL DEFAULT '',
  closer_body TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE TABLE mission_answers (
  mission_id TEXT PRIMARY KEY NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  answer_norm TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE TABLE notices (
  id TEXT PRIMARY KEY NOT NULL,
  body TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT
) STRICT;

CREATE TABLE gm_admins (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE TABLE gm_attempts (
  attempted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE TABLE gm_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  pass_hash TEXT NOT NULL
) STRICT;

CREATE TABLE gm_quest_unlocks (
  quest_id TEXT NOT NULL,
  step INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (quest_id, step)
) STRICT;
