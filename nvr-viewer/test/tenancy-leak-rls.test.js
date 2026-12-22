// T3.19 / spec §14.4 point 9: the row-level security backstop. Every tenant table (listed from the catalogue,
// so a new table is covered without editing this file) has rows of Acme, Beta and Solo; a tenant transaction
// (nvr_app) for one org reads only that org's rows, writes only there, and cannot move a row to another org.
// Tables without row-level security are either closed to nvr_app or are the global catalogue.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './helpers/test-db.js';
import { buildLeakWorld, tenantTables, SEEDERS, SEEDED_WITH } from './helpers/leak-world.js';

/** Tables without row-level security that nvr_app may read: the global catalogue, nothing per org. */
const GLOBAL_READ = Object.freeze(['features', 'permissions', 'plan_features', 'plans', 'platform_state', 'platform_switches',
  'schema_migrations']);
/** Tables whose fixture rows already cover the foreign orgs (no seeder of their own). */
const FIXTURE_COVERED = Object.freeze(['cameras', 'grants', 'memberships', 'recorders', 'sites', 'support_sessions']);
/** Rows with no org that every org reads: the built-in roles and their permissions. */
const BUILTIN_NULL = Object.freeze(['roles', 'role_permissions']);

let t;
let world;
let tables;
const ORG_KEYS = ['acme', 'beta', 'solo', 'moreyeahs', 'secureco', 'closed', 'platform'];

before(async () => {
  t = await openTestDb();
  ({ world } = await buildLeakWorld(t));
  tables = await tenantTables(t);
});
after(async () => { await t?.close(); });

const orgId = (key) => world.ids.orgs[key];
const userId = (key) => world.ids.users[key];
const keyOf = (id) => ORG_KEYS.find((k) => orgId(k) === id) ?? String(id);
const asTenant = (ctx, fn) => t.db.tenant({ requestId: 'leak', ...ctx }, fn);

test('every app table is row-level secured, closed to nvr_app, or the global catalogue', async () => {
  const { rows } = await t.admin.query(`select c.relname, c.relrowsecurity as rls, c.relforcerowsecurity as force,
      has_table_privilege('nvr_app', c.oid, 'select') as s, has_table_privilege('nvr_app', c.oid, 'insert') as i,
      has_table_privilege('nvr_app', c.oid, 'update') as u, has_table_privilege('nvr_app', c.oid, 'delete') as d
    from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'app' and c.relkind in ('r', 'p') order by 1`);
  const bad = rows.filter((r) => {
    if (r.rls) return !r.force;
    if (GLOBAL_READ.includes(r.relname)) return r.i || r.u || r.d;
    return r.s || r.i || r.u || r.d;
  }).map((r) => r.relname);
  assert.deepEqual(bad, [], 'without forced RLS, nvr_app must have no rights (or read-only on the global catalogue)');
});

test('every tenant table has rows of Beta and Solo to leak (a new table needs a seeder in leak-world.js)', async () => {
  const missing = [];
  for (const table of tables) {
    if (!FIXTURE_COVERED.includes(table) && !SEEDERS[table] && !SEEDED_WITH[table]) missing.push(`${table}: no seeder`);
    const { rows } = await t.admin.query(`select count(*)::int as n from app.${table} where org_id = any($1::uuid[])`,
      [[orgId('beta')]]);
    if (rows[0].n === 0 && table !== 'support_sessions' && table !== 'org_feature_overrides') missing.push(`${table}: no Beta row`);
  }
  assert.deepEqual(missing, []);
});

/** Every org_id a context reads in a table (null for the built-in rows). */
const visibleOrgs = (ctx, table) => asTenant(ctx, async (q) => [...new Set((await q.query(`select org_id from app.${table}`)).rows
  .map((r) => r.org_id))]);

test('each org\'s context reads only its own rows, in every tenant table, for every member', async () => {
  const leaks = [];
  const contexts = [
    ...['acme-owner', 'acme-admin', 'acme-operator', 'acme-viewer', 'acme-guard', 'acme-contractor'].map((u) => [u, 'acme']),
    ['beta-owner', 'beta'], ['beta-viewer', 'beta'], ['solo', 'solo'], ['my-owner', 'moreyeahs'], ['sec-owner', 'secureco'],
    ['closed-owner', 'closed'],
  ];
  for (const [user, org] of contexts) {
    for (const table of tables) {
      const seen = await visibleOrgs({ userId: userId(user), orgIds: [orgId(org)] }, table);
      const foreign = seen.filter((o) => o !== orgId(org) && !(o === null && BUILTIN_NULL.includes(table)));
      if (foreign.length) leaks.push(`${user}@${org} reads ${table} of ${foreign.map(keyOf).join(', ')}`);
    }
  }
  assert.deepEqual(leaks, []);
});

test('two orgs in one context read those two only; no org reads nothing but the built-in rows', async () => {
  const pair = [orgId('acme'), orgId('moreyeahs')];
  for (const table of tables) {
    const seen = await visibleOrgs({ userId: userId('my-owner'), orgIds: pair }, table);
    assert.deepEqual(seen.filter((o) => o !== null && !pair.includes(o)).map(keyOf), [], table);
    const none = await visibleOrgs({ userId: userId('acme-owner'), orgIds: [] }, table);
    assert.deepEqual(none.filter((o) => o !== null), [], `${table} with no org`);
  }
});

test('orgs, users and sessions: only the context\'s org, the people who share it, and one\'s own sessions', async () => {
  const ctx = { userId: userId('acme-viewer'), orgIds: [orgId('acme')] };
  const { orgs, users, sessions } = await asTenant(ctx, async (q) => ({
    orgs: (await q.query('select id from app.orgs')).rows.map((r) => r.id),
    users: (await q.query('select id from app.users')).rows.map((r) => r.id),
    sessions: (await q.query('select user_id from app.sessions')).rows.map((r) => r.user_id),
  }));
  assert.deepEqual(orgs.map(keyOf), ['acme']);
  const members = (await t.admin.query(`select user_id from app.memberships where org_id = $1`, [orgId('acme')])).rows.map((r) => r.user_id);
  assert.deepEqual(users.filter((u) => !members.includes(u)), [], 'no one outside Acme');
  for (const outsider of ['beta-owner', 'solo', 'super', 'sec-owner']) assert.ok(!users.includes(userId(outsider)), outsider);
  assert.deepEqual([...new Set(sessions)].filter((u) => u !== ctx.userId), [], 'only one\'s own sessions');
});

/** Runs a statement as Acme's writer; the answer is 'refused' (an error) or the number of rows changed. */
async function asAcmeWriter(sql, params) {
  try {
    return await asTenant({ userId: userId('acme-owner'), orgIds: [orgId('acme')], writeOrgId: orgId('acme') },
      async (q) => (await q.query(sql, params)).rowCount ?? 0);
  } catch {
    return 'refused';
  }
}

test('Acme\'s writer changes no other org\'s rows, and cannot move its own rows to another org', async () => {
  const leaks = [];
  for (const table of tables) {
    for (const foreign of ['beta', 'solo']) {
      const updated = await asAcmeWriter(`update app.${table} set org_id = org_id where org_id = $1`, [orgId(foreign)]);
      if (updated !== 0 && updated !== 'refused') leaks.push(`${table}: updated ${updated} ${foreign} rows`);
      const deleted = await asAcmeWriter(`delete from app.${table} where org_id = $1`, [orgId(foreign)]);
      if (deleted !== 0 && deleted !== 'refused') leaks.push(`${table}: deleted ${deleted} ${foreign} rows`);
    }
    const moved = await asAcmeWriter(`update app.${table} set org_id = $2 where org_id = $1`, [orgId('acme'), orgId('beta')]);
    if (moved !== 0 && moved !== 'refused') leaks.push(`${table}: moved ${moved} rows to Beta`);
  }
  assert.deepEqual(leaks, []);
  const still = await t.admin.query(`select count(*)::int as n from app.views where org_id = $1`, [orgId('beta')]);
  assert.equal(still.rows[0].n, 1, 'Beta\'s rows are intact');
});

test('Acme\'s writer cannot insert rows into another org; a reader cannot insert at all', async () => {
  const beta = orgId('beta');
  const inserts = [
    ['views', `insert into app.views (org_id, slug, name, layout, tiles) values ($1, 'x-leak', 'x', 4, '[]')`, [beta]],
    ['sites', `insert into app.sites (org_id, name) values ($1, 'x-leak')`, [beta]],
    ['groups', `insert into app.groups (org_id, name) values ($1, 'x-leak')`, [beta]],
    ['audit_events', `insert into app.audit_events (org_id, platform_visible, actor_kind, action, outcome)
      values ($1, false, 'user', 'leak.write', 'success')`, [beta]],
  ];
  for (const [table, sql, params] of inserts) assert.equal(await asAcmeWriter(sql, params), 'refused', table);
  const reader = await asTenant({ userId: userId('acme-owner'), orgIds: [orgId('acme')] },
    (q) => q.query(`insert into app.sites (org_id, name) values ($1, 'x-reader')`, [orgId('acme')])).then(() => 'ok', () => 'refused');
  assert.equal(reader, 'refused', 'no write org, no write');
});

test('control: the same queries do find each org\'s own rows (the checks above are not vacuous)', async () => {
  for (const [user, org] of [['acme-owner', 'acme'], ['beta-owner', 'beta'], ['solo', 'solo']]) {
    for (const table of ['views', 'clips', 'audit_events', 'invitations', 'share_links', 'settings_snapshots']) {
      assert.deepEqual(await visibleOrgs({ userId: userId(user), orgIds: [orgId(org)] }, table), [orgId(org)], `${org} ${table}`);
    }
  }
});
