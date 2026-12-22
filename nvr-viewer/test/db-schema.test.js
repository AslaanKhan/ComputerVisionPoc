// The schema rules of migrations 0001-0003 (spec §3.2-§3.4, §3.10) and the RLS schema check of §4.3.
// The §4.3 checks are generic: they cover every table of schema app, so later migrations are held to them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './helpers/test-db.js';
import { seedCatalogue, seedOrg, seedSite, policyVersion, failure } from './helpers/db-seed.js';

/** Tables with org_id whose policies are not the standard tenant pair; each was reviewed (§4.3). */
const POLICY_EXCEPTIONS = new Set(['roles', 'role_permissions', 'audit_events', 'support_sessions', 'org_feature_overrides']);
/** Tables with org_id and no RLS on purpose: nvr_app has no privilege on them at all. */
const NO_APP_ACCESS = new Set(['org_keys', 'platform_staff_orgs']);
const PRIVILEGES = ['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger'];

let t;
before(async () => {
  t = await openTestDb();
  await seedCatalogue(t.admin);
});
after(() => t.close());

const rows = async (sql, params) => (await t.admin.query(sql, params)).rows;

test('the migrations apply and pass the startup schema check', async () => {
  await t.checkSchema();
});

test('§4.3: every table with org_id has RLS enabled and forced, with the tenant policies or a reviewed exception', async () => {
  const tables = await rows(`select c.relname, c.relrowsecurity rls, c.relforcerowsecurity forced,
      coalesce(array_agg(p.polname order by p.polname) filter (where p.polname is not null), '{}') policies
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped
    left join pg_policy p on p.polrelid = c.oid
    where n.nspname = 'app' and c.relkind in ('r', 'p') group by 1, 2, 3 order by 1`);
  assert.ok(tables.length >= 4, 'expected tenant tables');
  for (const { relname, rls, forced, policies } of tables) {
    if (NO_APP_ACCESS.has(relname)) continue;
    assert.ok(rls && forced, `${relname}: RLS must be enabled and forced`);
    if (POLICY_EXCEPTIONS.has(relname)) {
      assert.ok(policies.length > 0, `${relname}: needs its reviewed policies`);
    } else {
      assert.ok(policies.includes('tenant_read') && policies.includes('tenant_write'), `${relname}: tenant_read and tenant_write`);
    }
  }
});

test('§4.3: org_keys (and platform_staff_orgs, once it exists) give nvr_app no privilege at all', async () => {
  const present = (await rows(`select tablename from pg_tables where schemaname = 'app' and tablename = any ($1)`,
    [[...NO_APP_ACCESS]])).map((r) => r.tablename);
  assert.ok(present.includes('org_keys'));
  for (const table of present) {
    for (const priv of PRIVILEGES) {
      const [{ ok }] = await rows('select has_table_privilege($1, $2, $3) ok', ['nvr_app', `app.${table}`, priv]);
      assert.equal(ok, false, `nvr_app must not have ${priv} on ${table}`);
    }
  }
});

test('§4.3: orgs has RLS forced; nvr_app is no superuser, has no BYPASSRLS and owns nothing in app', async () => {
  const [orgs] = await rows("select relrowsecurity, relforcerowsecurity from pg_class where oid = 'app.orgs'::regclass");
  assert.deepEqual(orgs, { relrowsecurity: true, relforcerowsecurity: true });
  const [role] = await rows("select rolsuper, rolbypassrls from pg_roles where rolname = 'nvr_app'");
  assert.deepEqual(role, { rolsuper: false, rolbypassrls: false });
  const owned = await rows(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'app' and pg_get_userbyid(c.relowner) <> 'nvr_owner'`);
  assert.deepEqual(owned, [], 'everything in app is owned by nvr_owner');
});

test('there is at most one platform org, and it has no parent', async () => {
  await seedOrg(t.admin, { slug: 'platform', kind: 'platform', plan: 'internal' });
  const second = await failure(() => seedOrg(t.admin, { slug: 'platform-two', kind: 'platform', plan: 'internal' }));
  assert.match(second.message, /orgs_one_platform|duplicate key/);
});

test('depth 2: only a top-level integrator has customer orgs, and those are personal or business', async () => {
  const integrator = await seedOrg(t.admin, { slug: 'secureco', kind: 'integrator' });
  const acme = await seedOrg(t.admin, { slug: 'acme', parent: integrator });
  await seedOrg(t.admin, { slug: 'solo-home', kind: 'personal', parent: integrator });
  const refused = [
    { slug: 'grandchild', parent: acme },                                 // depth 3
    { slug: 'sub-integrator', kind: 'integrator', parent: integrator },   // an integrator under a parent
    { slug: 'under-business', parent: (await seedOrg(t.admin, { slug: 'plain-business' })) },
  ];
  for (const org of refused) {
    const err = await failure(() => seedOrg(t.admin, org));
    assert.match(err.message, /depth 2/, org.slug);
  }
  const moved = await failure(() => t.admin.query("update app.orgs set kind = 'business' where id = $1", [integrator]));
  assert.match(moved.message, /must stay an integrator/);
});

test('sites follow RLS: an org sees and writes only its own', async () => {
  const a = await seedOrg(t.admin, { slug: 'site-a' });
  const b = await seedOrg(t.admin, { slug: 'site-b' });
  await seedSite(t.admin, a);
  await seedSite(t.admin, b);
  const seen = await t.db.tenant({ orgIds: [a] }, async (q) => (await q.query('select org_id from app.sites')).rows);
  assert.deepEqual(seen, [{ org_id: a }]);
  const err = await failure(() => t.db.tenant({ orgIds: [a], writeOrgId: a }, (q) =>
    q.query("insert into app.sites (org_id, name) values ($1, 'Sneaky')", [b])));
  assert.match(err.message, /row-level security/);
  const readOnly = await failure(() => t.db.tenant({ orgIds: [a] }, (q) =>
    q.query("insert into app.sites (org_id, name) values ($1, 'Gate')", [a])));
  assert.match(readOnly.message, /row-level security/);
});

test('an override bumps only its own org\'s policy_version, even when written by nvr_system', async () => {
  const a = await seedOrg(t.admin, { slug: 'bump-a' });
  const b = await seedOrg(t.admin, { slug: 'bump-b' });
  await t.db.system('platform-console', (q) => q.query(`insert into app.org_feature_overrides
    (org_id, feature_key, enabled, reason, set_by) values ($1, 'live.view', false, 'trial ended', $2)`, [a, a]));
  assert.deepEqual([await policyVersion(t.admin, a), await policyVersion(t.admin, b)], [2, 1]);
  await t.db.system('platform-console', (q) => q.query('update app.org_feature_overrides set enabled = true where org_id = $1', [a]));
  await t.db.system('platform-console', (q) => q.query('delete from app.org_feature_overrides where org_id = $1', [a]));
  assert.deepEqual([await policyVersion(t.admin, a), await policyVersion(t.admin, b)], [4, 1]);
});

test('nvr_app reads its org\'s overrides but cannot write them, and cannot change its plan', async () => {
  const a = await seedOrg(t.admin, { slug: 'ofo-a' });
  await t.admin.query(`insert into app.org_feature_overrides (org_id, feature_key, enabled, reason, set_by)
    values ($1, 'live.view', true, 'promo', $2)`, [a, a]);
  const seen = await t.db.tenant({ orgIds: [a], writeOrgId: a }, async (q) =>
    (await q.query('select feature_key from app.org_feature_overrides')).rows);
  assert.deepEqual(seen, [{ feature_key: 'live.view' }]);
  const write = await failure(() => t.db.tenant({ orgIds: [a], writeOrgId: a }, (q) =>
    q.query('delete from app.org_feature_overrides where org_id = $1', [a])));
  assert.match(write.message, /permission denied/);
  const plan = await failure(() => t.db.tenant({ orgIds: [a], writeOrgId: a }, (q) =>
    q.query("update app.orgs set plan_key = 'business' where id = $1", [a])));
  assert.match(plan.message, /permission denied/);
  const renamed = await t.db.tenant({ orgIds: [a], writeOrgId: a }, (q) =>
    q.query("update app.orgs set name = 'Renamed' where id = $1", [a]));
  assert.equal(renamed.rowCount, 1);
});

test('org_keys: nvr_system reads and writes them; deleting the org deletes its keys (crypto-shredding)', async () => {
  const a = await seedOrg(t.admin, { slug: 'keys-a' });
  await t.db.system('crypto', (q) => q.query(`insert into app.org_keys (org_id, version, wrapped_dek, kek_id)
    values ($1, 1, '\\x01'::bytea, 'file:v1')`, [a]));
  const denied = await failure(() => t.db.tenant({ orgIds: [a] }, (q) => q.query('select * from app.org_keys')));
  assert.match(denied.message, /permission denied/);
  await t.admin.query('delete from app.orgs where id = $1', [a]);
  assert.deepEqual(await rows('select org_id from app.org_keys where org_id = $1', [a]), []);
});
