// One-off copy Neon -> D1 (safe to run again before cut-over). Prints counts and checksums only.
// Env: NEON_URL, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN. Needs psql. Delete this script after cut-over.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const { NEON_URL, CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
if (!NEON_URL || !account || !token) throw new Error('NEON_URL, CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required');
const config = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
const database = config.match(/"database_id":\s*"([^"]+)"/)[1];

// Parent tables first.
const tables = ['auth_users', 'profiles', 'missions', 'mission_claims', 'mission_rewards', 'mission_answers', 'notices', 'gm_admins', 'gm_attempts', 'gm_config', 'gm_quest_unlocks'];

const psql = (sql) => JSON.parse(execFileSync(process.env.PSQL ?? 'psql', [NEON_URL, '-XAt', '-c', sql], {
  encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, PGOPTIONS: '-c default_transaction_read_only=on -c TimeZone=UTC' }
}));

async function d1(body) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${database}/query`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  const result = await response.json();
  // Error text can echo row values, so only the codes are shown.
  if (!result.success) throw new Error(`D1 failed: ${response.status} ${result.errors?.map((e) => e.code).join(',')}`);
  return result.result.map((entry) => entry.results);
}

const convert = (row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key,
  typeof value === 'boolean' ? Number(value) : value !== null && key.endsWith('_at') ? new Date(value).toISOString() : value]));
const checksum = (rows) => createHash('sha256').update(rows.map((row) => JSON.stringify(Object.keys(row).sort().map((key) => [key, row[key]]))).sort().join('\n')).digest('hex').slice(0, 16);

const source = {};
for (const table of tables) {
  const from = table === 'auth_users' ? 'auth.users' : `public.${table}`;
  source[table] = psql(`select coalesce(json_agg(t), '[]') from ${from} t`).map(convert);
}
const sequence = psql('select row_to_json(s) from (select last_value, is_called from public.burner_name_seq) s');
const counter = Number(sequence.last_value) - (sequence.is_called ? 0 : 1);

// A user that only D1 knows means D1 already takes live traffic: never wipe it.
const [existing] = await d1({ sql: 'select id from auth_users' });
const known = new Set(source.auth_users.map((row) => row.id));
if (existing.some((row) => !known.has(row.id))) throw new Error('D1 has users that Neon does not have. Refusing to overwrite.');

// One batch = one transaction.
const batch = [...tables].reverse().map((table) => ({ sql: `delete from ${table}` }));
for (const table of tables) {
  for (const row of source[table]) {
    const keys = Object.keys(row);
    batch.push({ sql: `insert into ${table} (${keys.join(',')}) values (${keys.map(() => '?').join(',')})`, params: keys.map((key) => row[key]) });
  }
}
batch.push({ sql: `update counters set value = ${counter} where name = 'burner_name'` });
await d1({ batch });

const report = {};
let same = true;
for (const table of tables) {
  const [rows] = await d1({ sql: `select * from ${table}` });
  report[table] = { neon: source[table].length, d1: rows.length, checksum: checksum(source[table]), match: checksum(rows) === checksum(source[table]) };
  same &&= report[table].match && rows.length === source[table].length;
}
const [[stored]] = await d1({ sql: "select value from counters where name = 'burner_name'" });
report.counter = { neon: counter, d1: stored.value, match: counter === stored.value };
console.log(JSON.stringify(report, null, 1));
if (!same || !report.counter.match) process.exitCode = 1;
