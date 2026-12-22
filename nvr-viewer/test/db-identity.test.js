// Migration 0004, identity (spec §3.6, §3.7, §4.3): nvr_app never reaches credentials, tokens or
// throttling state; a user sees and revokes only their own sessions.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './helpers/test-db.js';
import { seedUser, seedSession, failure } from './helpers/db-seed.js';

/** §4.3: nvr_app has no privilege at all on these (platform_staff joins once 0009 exists). */
const SECRET_TABLES = ['password_credentials', 'totp_credentials', 'recovery_codes', 'webauthn_credentials',
  'oidc_identities', 'org_keys', 'email_tokens', 'auth_challenges', 'login_throttle', 'rate_limits', 'email_outbox'];
const LATER_SECRET_TABLES = ['platform_staff'];
const PRIVILEGES = ['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger'];

let t; let ann; let bob; let annSession; let bobSession;
before(async () => {
  t = await openTestDb();
  ann = await seedUser(t.admin, 'ann@example.com');
  bob = await seedUser(t.admin, 'bob@example.com');
  annSession = await seedSession(t.admin, ann, 'ann-1');
  await seedSession(t.admin, ann, 'ann-2');
  bobSession = await seedSession(t.admin, bob, 'bob-1');
});
after(() => t.close());

const asUser = (userId, fn) => t.db.tenant({ userId, orgIds: [] }, fn);
const can = async (role, table, priv) => (await t.admin.query('select has_table_privilege($1, $2, $3) ok',
  [role, `app.${table}`, priv])).rows[0].ok;

test('§4.3 grants: nvr_app has no privilege, not even on one column, on credentials, tokens and throttling', async () => {
  const existing = new Set((await t.admin.query("select tablename from pg_tables where schemaname = 'app'")).rows.map((r) => r.tablename));
  for (const table of SECRET_TABLES) assert.ok(existing.has(table), `${table} exists`);
  for (const table of [...SECRET_TABLES, ...LATER_SECRET_TABLES].filter((x) => existing.has(x))) {
    for (const priv of PRIVILEGES) assert.equal(await can('nvr_app', table, priv), false, `${table}: ${priv}`);
    const [{ any }] = (await t.admin.query("select has_any_column_privilege('nvr_app', $1, 'select') as any", [`app.${table}`])).rows;
    assert.equal(any, false, `${table}: no column privilege`);
  }
});

test('nvr_system can read and write the identity tables it serves', async () => {
  for (const table of SECRET_TABLES.filter((x) => x !== 'org_keys')) {
    for (const priv of ['select', 'insert', 'update', 'delete']) assert.equal(await can('nvr_system', table, priv), true, `${table}: ${priv}`);
  }
});

test('a password hash is out of reach for a tenant request, and reachable for db.system(\'auth\')', async () => {
  await t.db.system('auth', (q) => q.query("insert into app.password_credentials (user_id, phc) values ($1, 'marker')", [ann]));
  const denied = await failure(() => asUser(ann, (q) => q.query('select phc from app.password_credentials')));
  assert.match(denied.message, /permission denied/);
  const seen = await t.db.system('auth', async (q) => (await q.query('select count(*)::int n from app.password_credentials')).rows[0].n);
  assert.equal(seen, 1);
});

test('sessions RLS: a user lists only their own sessions, and never sees a token hash', async () => {
  const mine = await asUser(ann, async (q) => (await q.query('select user_id from app.sessions')).rows);
  assert.deepEqual(mine, [{ user_id: ann }, { user_id: ann }]);
  const nobody = await t.db.tenant({ orgIds: [] }, async (q) => (await q.query('select id from app.sessions')).rows);
  assert.deepEqual(nobody, []);
  const hash = await failure(() => asUser(ann, (q) => q.query('select token_hash from app.sessions')));
  assert.match(hash.message, /permission denied/);
});

test('sessions RLS: a user revokes their own session, never someone else\'s, and changes nothing else', async () => {
  const revoke = (userId, id) => asUser(userId, (q) =>
    q.query("update app.sessions set revoked_at = now(), revoked_reason = 'signed_out' where id = $1", [id]));
  assert.equal((await revoke(bob, annSession)).rowCount, 0);
  assert.equal((await revoke(ann, annSession)).rowCount, 1);
  const moved = await failure(() => asUser(ann, (q) => q.query('update app.sessions set user_id = $1 where id = $2', [bob, annSession])));
  assert.match(moved.message, /permission denied/);
  const created = await failure(() => asUser(ann, (q) => q.query(`insert into app.sessions (token_hash, kind, user_id,
    auth_at, security_version, idle_expires_at, absolute_expires_at) values ('\\x00', 'user', $1, now(), 1, now(), now())`, [ann])));
  assert.match(created.message, /permission denied/);
  const bobs = await t.admin.query('select revoked_at from app.sessions where id = $1', [bobSession]);
  assert.equal(bobs.rows[0].revoked_at, null);
});

test('users: you change your own name, not your email, status or anyone else', async () => {
  const rename = (userId, target) => asUser(userId, (q) => q.query("update app.users set display_name = 'New' where id = $1", [target]));
  assert.equal((await rename(ann, ann)).rowCount, 1);
  assert.equal((await rename(ann, bob)).rowCount, 0);
  for (const column of ['email', 'status', 'security_version', 'is_platform_staff']) {
    const err = await failure(() => asUser(ann, (q) => q.query(`update app.users set ${column} = ${column} where id = $1`, [ann])));
    assert.match(err.message, /permission denied/, column);
  }
  const stranger = await asUser(ann, async (q) => (await q.query('select id from app.users where id = $1', [bob])).rows);
  assert.deepEqual(stranger, [], 'a user who shares no org is invisible');
});

test('session and challenge shapes: a guest session needs a share link; a user session needs a user', async () => {
  const noUser = await failure(() => t.admin.query(`insert into app.sessions (token_hash, kind, auth_at, security_version,
    idle_expires_at, absolute_expires_at) values ('\\x01', 'user', now(), 1, now(), now())`));
  assert.match(noUser.message, /check constraint/);
  const guestWithoutLink = await failure(() => t.admin.query(`insert into app.sessions (token_hash, kind, auth_at,
    security_version, idle_expires_at, absolute_expires_at) values ('\\x02', 'guest', now(), 1, now(), now())`));
  assert.match(guestWithoutLink.message, /check constraint/);
});
