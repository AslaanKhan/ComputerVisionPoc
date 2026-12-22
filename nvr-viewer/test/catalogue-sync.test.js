// T1.5: the catalogue sync at startup (spec §3.3, §3.8). The code is the source of truth for features,
// permissions and built-in roles; built-in plan values are seeded once and then belong to the platform
// console. Idempotent; bumps platform_state only when something changed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './helpers/test-db.js';
import { diffRows, desiredFeatureRows, desiredPlanRows, desiredPlanFeatureRows } from '../src/features/sync.js';
import { desiredPermissionRows, desiredRoleRows, syncCatalogue } from '../src/policy/sync.js';
import { FEATURE_KEYS } from '../src/features/catalogue.js';
import { PLAN_KEYS } from '../src/features/plans.js';
import { PERMISSION_KEYS } from '../src/policy/permissions.js';
import { ORG_ROLES, PLATFORM_ROLES } from '../src/policy/roles.js';

test('diffRows: inserts the missing, updates the changed, ignores extras (pure)', () => {
  const current = [{ key: 'a', name: 'A', n: '1' }, { key: 'b', name: 'B', n: null }, { key: 'x', name: 'X' }];
  const desired = [{ key: 'a', name: 'A', n: 1 }, { key: 'b', name: 'B2', n: null }, { key: 'c', name: 'C', n: 3 }];
  const d = diffRows(current, desired, { keyOf: (r) => r.key, fields: ['name', 'n'], normalize: { n: (v) => (v === null ? null : Number(v)) } });
  assert.deepEqual(d.inserts.map((r) => r.key), ['c']);
  assert.deepEqual(d.updates.map((r) => r.key), ['b']);
  assert.deepEqual(d.extras.map((r) => r.key), ['x']);
  const arrays = diffRows([{ key: 'a', req: ['x', 'y'] }], [{ key: 'a', req: ['x', 'y'] }], { keyOf: (r) => r.key, fields: ['req'] });
  assert.equal(arrays.updates.length, 0, 'arrays compare by value');
});

test('desired rows cover the whole catalogue', () => {
  assert.equal(desiredFeatureRows().length, FEATURE_KEYS.length);
  assert.deepEqual(desiredFeatureRows().find((r) => r.key === 'audit.export').requires, ['audit.log']);
  assert.equal(desiredPlanRows().length, PLAN_KEYS.length);
  assert.equal(desiredPlanFeatureRows().length, PLAN_KEYS.length * FEATURE_KEYS.length);
  const unlimited = desiredPlanFeatureRows().find((r) => r.plan_key === 'internal' && r.feature_key === 'limit.recorders');
  assert.equal(unlimited.limit_value, null);
  assert.equal(desiredPermissionRows().length, PERMISSION_KEYS.length);
  const roles = desiredRoleRows();
  assert.equal(roles.length, Object.keys(ORG_ROLES).length + Object.keys(PLATFORM_ROLES).length);
  assert.deepEqual(roles.find((r) => r.key === 'billing').permissions,
    [...PLATFORM_ROLES.billing.platformPerms].sort());
  assert.equal(roles.find((r) => r.key === 'owner').scope, 'org');
});

// ---- PGlite ----------------------------------------------------------------------------------------

let t;
const ROLE_TABLES = `
  create table if not exists app.roles (
    id uuid primary key default uuidv7(), org_id uuid, key text, name text not null, description text not null default '',
    scope text not null check (scope in ('org', 'platform')), is_builtin boolean not null default false,
    created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
    unique nulls not distinct (org_id, name), check (is_builtin = (org_id is null)));
  create table if not exists app.role_permissions (
    role_id uuid not null references app.roles(id) on delete cascade, org_id uuid,
    permission text not null references app.permissions(key), primary key (role_id, permission));
  grant select, insert, update, delete on app.roles, app.role_permissions to nvr_app, nvr_system;`;

const sync = () => t.db.system('policy-load', (q) => syncCatalogue(q));
const version = async () => Number((await t.admin.query('select version from app.platform_state')).rows[0].version);
const count = async (table, where = 'true') =>
  Number((await t.admin.query(`select count(*)::int as n from ${table} where ${where}`)).rows[0].n);

before(async () => {
  t = await openTestDb();
  // Until the DB lane's 0005 lands, make the role tables as the spec (§3.8) has them.
  await t.pglite.exec(ROLE_TABLES);
});
after(async () => { await t?.close(); });

test('sync: a fresh database is seeded and platform_state is bumped once', async () => {
  const before = await version();
  const r = await sync();
  assert.equal(r.changed, true);
  assert.equal(await version(), before + 1);
  assert.equal(await count('app.features'), FEATURE_KEYS.length);
  assert.equal(await count('app.plans', 'is_builtin'), PLAN_KEYS.length);
  assert.equal(await count('app.plan_features'), PLAN_KEYS.length * FEATURE_KEYS.length);
  assert.equal(await count('app.permissions'), PERMISSION_KEYS.length);
  assert.equal(await count('app.roles', 'is_builtin and org_id is null'), 13);
  const owner = await count('app.role_permissions rp join app.roles r on r.id = rp.role_id', "r.key = 'owner'");
  assert.equal(owner, ORG_ROLES.owner.perms.size);
  const feature = (await t.admin.query(`select requires, platform_only from app.features where key = 'ai.lab'`)).rows[0];
  assert.deepEqual(feature, { requires: [], platform_only: true });
  const limit = (await t.admin.query(`select limit_value from app.plan_features
    where plan_key = 'business' and feature_key = 'limit.recorders'`)).rows[0];
  assert.equal(Number(limit.limit_value), 25);
});

test('sync: running it again changes nothing and does not bump the version', async () => {
  const before = await version();
  const r = await sync();
  assert.equal(r.changed, false);
  assert.deepEqual(r.counts, { features: 0, plans: 0, planFeatures: 0, permissions: 0, roles: 0, rolePermissions: 0 });
  assert.equal(await version(), before);
});

test('sync: code wins for features, permissions and built-in roles; the console wins for plan values', async () => {
  await t.admin.query(`update app.features set name = 'Old name', requires = '{}' where key = 'audit.export'`);
  await t.admin.query(`update app.permissions set is_sensitive = false where key = 'settings.restore'`);
  await t.admin.query(`update app.plan_features set enabled = true where plan_key = 'free' and feature_key = 'live.tours'`);
  await t.admin.query(`delete from app.plan_features where plan_key = 'pro' and feature_key = 'live.hd'`);
  const viewer = (await t.admin.query(`select id from app.roles where key = 'viewer' and org_id is null`)).rows[0].id;
  await t.admin.query(`insert into app.role_permissions (role_id, org_id, permission) values ($1, null, 'org.owner')`, [viewer]);
  await t.admin.query(`delete from app.role_permissions where role_id = $1 and permission = 'live.view'`, [viewer]);
  await t.admin.query(`insert into app.features (key, kind, category, name) values ('legacy.thing', 'switch', 'old', 'Old')`);
  const before = await version();

  const r = await sync();
  assert.equal(r.changed, true);
  assert.equal(await version(), before + 1);
  assert.deepEqual((await t.admin.query(`select name, requires from app.features where key = 'audit.export'`)).rows[0],
    { name: 'Audit export', requires: ['audit.log'] });
  assert.equal((await t.admin.query(`select is_sensitive from app.permissions where key = 'settings.restore'`)).rows[0]
    .is_sensitive, true);
  assert.equal((await t.admin.query(`select enabled from app.plan_features
    where plan_key = 'free' and feature_key = 'live.tours'`)).rows[0].enabled, true, 'a console edit is kept');
  assert.equal(await count('app.plan_features', "plan_key = 'pro' and feature_key = 'live.hd'"), 1, 'a missing row is back');
  const viewerPerms = (await t.admin.query(`select permission from app.role_permissions where role_id = $1
    order by permission`, [viewer])).rows.map((row) => row.permission);
  assert.deepEqual(viewerPerms, [...ORG_ROLES.viewer.perms].sort());
  assert.equal(await count('app.features', "key = 'legacy.thing'"), 1, 'an unknown key is never deleted');
  assert.deepEqual(r.unknown.features, ['legacy.thing']);
});

test('sync: custom plans and custom roles are left alone', async () => {
  await t.admin.query(`insert into app.plans (key, name) values ('custom-acme', 'Acme special')`);
  const before = await version();
  const r = await sync();
  assert.equal(r.changed, false);
  assert.equal(await version(), before);
  assert.equal(await count('app.plans', "key = 'custom-acme'"), 1);
  assert.equal(await count('app.plan_features', "plan_key = 'custom-acme'"), 0, 'the sync does not fill custom plans');
});
