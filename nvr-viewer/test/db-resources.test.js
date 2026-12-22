// Migrations 0007-0010 (spec §3.8, §3.9, §3.11, §3.12, §4.3): resources, sharing, platform and audit,
// plus the RLS backstop over every tenant table.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './helpers/test-db.js';
import { seedCatalogue, seedPermissions, seedUser, seedMembership, seedRole, failure } from './helpers/db-seed.js';
import { seedTenantWorld } from './helpers/db-world.js';

/** No RLS on purpose; nvr_app has no privilege on them (checked in db-schema.test.js). */
const NO_APP_ACCESS = new Set(['org_keys', 'platform_staff_orgs']);
/** What a refused cross-org write may say; never a unique or FK clash, which would prove nothing. */
const REFUSED = /row-level security|permission denied|does not exist|same org|role's org/;

let t; let A; let B;
before(async () => {
  t = await openTestDb();
  await seedCatalogue(t.admin);
  await seedPermissions(t.admin);
  A = await seedTenantWorld(t.admin, 'world-a', 'aaaa0001');
  B = await seedTenantWorld(t.admin, 'world-b', 'bbbb0001');
});
after(() => t.close());

const tenantTables = async () => (await t.admin.query(`select c.relname from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped
    where n.nspname = 'app' and c.relkind in ('r', 'p') order by 1`)).rows.map((r) => r.relname)
  .filter((name) => !NO_APP_ACCESS.has(name));

/** In org A's context, as A's Owner, with A as the write org. */
const asA = (fn) => t.db.tenant({ userId: A.owner, orgIds: [A.org], writeOrgId: A.org }, fn);
/** Runs fn in A's context and reports either its result or the refusal. */
const attempt = (fn) => asA(fn).then((r) => ({ rowCount: r.rowCount }), (err) => ({ error: err.message }));

test('RLS backstop: in org A\'s context, org B\'s rows of every tenant table are invisible', async () => {
  const tables = await tenantTables();
  assert.ok(tables.length >= 20, `all tenant tables (${tables.length})`);
  for (const table of tables) {
    const counts = await asA(async (q) => (await q.query(`select count(*) filter (where org_id = $1)::int a,
      count(*) filter (where org_id = $2)::int b from app.${table}`, [A.org, B.org])).rows[0]);
    assert.ok(counts.a > 0, `${table}: org A sees its own fixture row (add one to test/helpers/db-world.js)`);
    assert.equal(counts.b, 0, `${table}: org B's rows are invisible`);
  }
});

test('RLS backstop: org B\'s rows of every tenant table cannot be updated or deleted from org A', async () => {
  for (const table of await tenantTables()) {
    for (const sql of [`update app.${table} set org_id = org_id where org_id = $1`, `delete from app.${table} where org_id = $1`]) {
      const out = await attempt((q) => q.query(sql, [B.org]));
      if (out.error) assert.match(out.error, REFUSED, `${table}: ${sql}`);
      else assert.equal(out.rowCount, 0, `${table}: ${sql}`);
    }
  }
  const [{ n }] = (await t.admin.query('select count(*)::int n from app.recorders where org_id = $1', [B.org])).rows;
  assert.equal(n, 1, 'B still has its recorder');
});

test('RLS backstop: a copy of org B\'s row cannot be inserted from org A', async () => {
  for (const table of await tenantTables()) {
    const row = (await t.admin.query(`select row_to_json(x) j from app.${table} x where org_id = $1 limit 1`, [B.org])).rows[0].j;
    const out = await attempt((q) => q.query(
      `insert into app.${table} select * from json_populate_record(null::app.${table}, $1::json)`, [JSON.stringify(row)]));
    assert.ok(out.error, `${table}: the insert was refused`);
    assert.match(out.error, REFUSED, table);
  }
});

test('personal views and tours are hidden from everyone but their owner', async () => {
  const colleague = await seedUser(t.admin, 'colleague@world-a.test');
  const viewer = await seedRole(t.admin, { key: 'plain_viewer', name: 'Plain viewer' });
  await seedMembership(t.admin, A.org, colleague, viewer);
  const slugs = (userId) => t.db.tenant({ userId, orgIds: [A.org] }, async (q) =>
    (await q.query('select slug from app.views order by slug')).rows.map((r) => r.slug));
  assert.deepEqual(await slugs(A.owner), ['mine', 'shared']);
  assert.deepEqual(await slugs(colleague), ['shared']);
  assert.deepEqual(await slugs(null), ['shared'], 'an API key or guest has no personal views');
  const asColleague = (fn) => t.db.tenant({ userId: colleague, orgIds: [A.org], writeOrgId: A.org }, fn);
  assert.equal((await asColleague((q) => q.query("update app.views set name = 'Hacked' where slug = 'mine'"))).rowCount, 0);
  assert.equal((await asColleague((q) => q.query("delete from app.views where slug = 'mine'"))).rowCount, 0);
  const planted = await failure(() => asColleague((q) => q.query(`insert into app.views (org_id, slug, name, layout, tiles,
    owner_user_id) values ($1, 'planted', 'Planted', 1, '[]', $2)`, [A.org, A.owner])));
  assert.match(planted.message, /row-level security/);
  await asColleague((q) => q.query(`insert into app.tours (org_id, slug, name, secs, steps, owner_user_id)
    values ($1, 'my-round', 'My round', 5, '[]', $2)`, [A.org, colleague]));
  const tours = await t.db.tenant({ userId: A.owner, orgIds: [A.org] }, async (q) => (await q.query('select slug from app.tours')).rows);
  assert.deepEqual(tours, [{ slug: 'patrol' }]);
});

test('audit events: nvr_app may add and read its org\'s, never change or delete any; nvr_system only deletes', async () => {
  const add = (orgId) => asA((q) => q.query(`insert into app.audit_events (org_id, platform_visible, actor_kind, action, outcome)
    values ($1, false, 'user', 'recorder.update', 'success')`, [orgId]));
  await add(A.org);
  assert.match((await failure(() => add(B.org))).message, /row-level security/);
  for (const sql of ["update app.audit_events set action = 'x.y'", 'delete from app.audit_events', 'truncate app.audit_events']) {
    assert.match((await failure(() => asA((q) => q.query(sql)))).message, /permission denied/, sql);
  }
  // nvr_system as the retention job will use it (not built yet, so no module holds 'retention': the reason is a label).
  const changed = await failure(() => t.db.system('platform-console', (q) => q.query("update app.audit_events set outcome = 'failure'")));
  assert.match(changed.message, /audit events cannot be changed|permission denied/);
  const superuser = await failure(() => t.admin.query("update app.audit_events set outcome = 'failure'"));
  assert.match(superuser.message, /audit events cannot be changed/);
  const removed = await t.db.system('platform-console', (q) => q.query("delete from app.audit_events where action = 'recorder.update'"));
  assert.equal(removed.rowCount, 1);
});

// Review L2 (migration 0033): the tenant role no longer writes them; the audit module's capability does.
test('audit events without an org are written by nvr_system only, and read only by the platform', async () => {
  const insert = `insert into app.audit_events (org_id, platform_visible, actor_kind, action, outcome)
    values (null, true, 'user', 'auth.sign_in', 'denied')`;
  assert.match((await failure(() => asA((q) => q.query(insert)))).message, /row-level security/);
  await t.db.system('auth', (q) => q.query(insert));
  const seen = await asA(async (q) => (await q.query('select count(*)::int n from app.audit_events where org_id is null')).rows[0].n);
  assert.equal(seen, 0);
  const platform = await t.db.system('platform-console', async (q) =>
    (await q.query('select count(*)::int n from app.audit_events where org_id is null')).rows[0].n);
  assert.equal(platform, 1);
});

test('a share link reaches only its own org\'s resource, and names exactly one', async () => {
  const link = (cols, vals, params) => t.admin.query(`insert into app.share_links (org_id, token_hash, resource_type, ${cols},
    permissions, valid_until, created_by) values ($1, gen_random_uuid()::text::bytea, ${vals}, array['live.view'],
    now() + interval '1 day', $2)`, params);
  for (const [cols, vals, id] of [['camera_id', "'camera', $3", B.camera], ['view_id', "'view', $3", B.view],
    ['clip_id', "'clip', $3", B.clip]]) {
    const err = await failure(() => link(cols, vals, [A.org, A.owner, id]));
    assert.equal(err.code, '23503', `${cols}: ${err.message}`);
  }
  const two = await failure(() => link('camera_id, view_id', "'camera', $3, $4", [A.org, A.owner, A.camera, A.view]));
  assert.match(two.message, /check constraint/);
  await link('view_id', "'view', $3", [A.org, A.owner, A.view]);
});

test('platform staff hold a built-in platform role; support sessions are org-visible and endable by the org', async () => {
  const orgRole = await seedRole(t.admin, { key: 'not_staff', name: 'Not staff' });
  const user = await seedUser(t.admin, 'wannabe@staff.test');
  const err = await failure(() => t.admin.query(`insert into app.platform_staff (user_id, platform_role_id, org_scope, granted_by)
    values ($1, $2, 'all', $1)`, [user, orgRole]));
  assert.match(err.message, /built-in platform role/);
  const ended = await asA((q) => q.query("update app.support_sessions set ended_at = now(), ended_reason = 'revoked_by_org'"));
  assert.equal(ended.rowCount, 1, 'A ends its own support session, not B\'s');
  const extend = await failure(() => asA((q) => q.query("update app.support_sessions set expires_at = now() + interval '7 hours'")));
  assert.match(extend.message, /permission denied/);
});
