// Migrations 0005-0006 (spec §3.5, §3.8): roles, memberships, groups, recorders, cameras and grants.
// Composite foreign keys keep every reference inside one org; the database keeps an Owner in every org,
// a device ID on one recorder, and bumps policy_version on every change that alters access.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './helpers/test-db.js';
import {
  seedCatalogue, seedOrg, seedSite, seedUser, seedPermissions, seedRole, ownerRole, seedMembership,
  seedRecorder, seedCamera, policyVersion, failure,
} from './helpers/db-seed.js';

let t; let owner; let viewer;
let n = 0;
/** A unique 8-hex public id per call. */
const pid = () => (0xa0000000 + (n += 1)).toString(16);

before(async () => {
  t = await openTestDb();
  await seedCatalogue(t.admin);
  await seedPermissions(t.admin);
  owner = await ownerRole(t.admin);
  viewer = await seedRole(t.admin, { key: 'viewer', name: 'Viewer', perms: ['live.view'] });
});
after(() => t.close());

/** An org with a site, a recorder with one camera, and an Owner. */
async function world(slug) {
  const org = await seedOrg(t.admin, { slug });
  const site = await seedSite(t.admin, org);
  const recorder = await seedRecorder(t.admin, org, site, { publicId: pid() });
  const camera = await seedCamera(t.admin, org, recorder);
  const boss = await seedUser(t.admin, `boss@${slug}.test`);
  await seedMembership(t.admin, org, boss, owner);
  const group = (await t.admin.query("insert into app.groups (org_id, name) values ($1, 'Managers') returning id", [org])).rows[0].id;
  return { org, site, recorder, camera, boss, group };
}

const write = (org, fn) => t.db.tenant({ orgIds: [org], writeOrgId: org }, fn);
const grantSql = (cols, vals) => `insert into app.grants (org_id, subject_type, subject_user_id, role_id, created_by, resource_type, ${cols})
  values ($1, 'user', $2, $3, $2, ${vals})`;

test('a cross-org reference is refused: grants, recorders, cameras, group members', async () => {
  const a = await world('fk-a');
  const b = await world('fk-b');
  const cases = [
    [grantSql('site_id', "'site', $4"), [a.org, a.boss, viewer, b.site]],
    [grantSql('recorder_id', "'recorder', $4"), [a.org, a.boss, viewer, b.recorder]],
    [grantSql('camera_id', "'camera', $4"), [a.org, a.boss, viewer, b.camera]],
    [`insert into app.grants (org_id, subject_type, subject_group_id, role_id, created_by, resource_type)
      values ($1, 'group', $2, $3, $4, 'org')`, [a.org, b.group, viewer, a.boss]],
    ["insert into app.recorders (public_id, org_id, site_id, name, vendor, connection) values ($1, $2, $3, 'x', 'auto', 'direct')",
      [pid(), a.org, b.site]],
    ['insert into app.cameras (org_id, recorder_id, camera_no) values ($1, $2, 9)', [a.org, b.recorder]],
    ['insert into app.group_members (org_id, group_id, user_id) values ($1, $2, $3)', [a.org, a.group, b.boss]],
  ];
  for (const [sql, params] of cases) {
    const err = await failure(() => t.admin.query(sql, params));
    assert.equal(err.code, '23503', `${sql.slice(0, 60)}: ${err.message}`);
  }
  // The same references inside one org are fine.
  await t.admin.query(grantSql('camera_id', "'camera', $4"), [a.org, a.boss, viewer, a.camera]);
});

test('a role given in an org is a built-in org role or one of the org\'s own', async () => {
  const a = await world('role-a');
  const b = await world('role-b');
  const bRole = await seedRole(t.admin, { orgId: b.org, name: 'B custom', perms: ['live.view'] });
  const platformRole = await seedRole(t.admin, { key: 'support', name: 'Support', scope: 'platform' });
  const someone = await seedUser(t.admin, 'someone@role.test');
  for (const role of [bRole, platformRole]) {
    const err = await failure(() => seedMembership(t.admin, a.org, someone, role));
    assert.match(err.message, /built-in org role or a role of the same org/);
  }
  const invite = await failure(() => t.admin.query(`insert into app.invitations (org_id, email, role_id, token_hash, invited_by,
    expires_at) values ($1, 'x@y.test', $2, '\\x01', $3, now() + interval '7 days')`, [a.org, bRole, a.boss]));
  assert.match(invite.message, /same org/);
  // Under nvr_app, org B's role is not even visible to org A.
  const asApp = await failure(() => write(a.org, (q) => q.query(
    'insert into app.memberships (org_id, user_id, role_id) values ($1, $2, $3)', [a.org, someone, bRole])));
  assert.match(asApp.message, /same org/);
});

test('custom roles: only org permissions, the org_id copy must match, and a role never changes org', async () => {
  const a = await world('custom-a');
  const role = await seedRole(t.admin, { orgId: a.org, name: 'Guards' });
  const platformPerm = await failure(() => write(a.org, (q) => q.query(
    "insert into app.role_permissions (role_id, org_id, permission) values ($1, $2, 'platform.orgs.manage')", [role, a.org])));
  assert.match(platformPerm.message, /only org permissions/);
  const nullCopy = await failure(() => t.admin.query(
    "insert into app.role_permissions (role_id, org_id, permission) values ($1, null, 'live.view')", [role]));
  assert.match(nullCopy.message, /must be the role's org/);
  await write(a.org, (q) => q.query("insert into app.role_permissions (role_id, org_id, permission) values ($1, $2, 'live.view')", [role, a.org]));
  const b = await world('custom-b');
  const moved = await failure(() => t.admin.query('update app.roles set org_id = $1 where id = $2', [b.org, role]));
  assert.match(moved.message, /cannot change its org/);
  const platformCustom = await failure(() => t.admin.query(
    "insert into app.roles (org_id, name, scope) values ($1, 'Staff', 'platform')", [a.org]));
  assert.match(platformCustom.message, /check constraint/);
});

test('a device ID is claimed by one recorder on the whole platform (per connection kind)', async () => {
  const a = await world('dev-a');
  const b = await world('dev-b');
  await seedRecorder(t.admin, a.org, a.site, { publicId: pid(), connection: 'isup', deviceId: 'DS-1234' });
  const hijack = await failure(() => seedRecorder(t.admin, b.org, b.site, { publicId: pid(), connection: 'isup', deviceId: 'DS-1234' }));
  assert.match(hijack.message, /recorders_device|duplicate key/);
  await seedRecorder(t.admin, b.org, b.site, { publicId: pid(), connection: 'autoconnect', deviceId: 'DS-1234' });
  for (const deviceId of ['', '', null, null]) await seedRecorder(t.admin, b.org, b.site, { publicId: pid(), deviceId });
  const publicId = pid();
  await seedRecorder(t.admin, a.org, a.site, { publicId });
  const dup = await failure(() => seedRecorder(t.admin, b.org, b.site, { publicId }));
  assert.match(dup.message, /public_id|duplicate key/);
});

test('the last active Owner cannot be removed, demoted or suspended; a second Owner makes it possible', async () => {
  const a = await world('owner-a');
  const tries = [
    'delete from app.memberships where org_id = $1 and user_id = $2',
    "update app.memberships set status = 'suspended' where org_id = $1 and user_id = $2",
    `update app.memberships set role_id = '${viewer}' where org_id = $1 and user_id = $2`,
  ];
  for (const sql of tries) {
    const err = await failure(() => write(a.org, (q) => q.query(sql, [a.org, a.boss])));
    assert.match(err.message, /at least one active Owner/, sql);
  }
  const second = await seedUser(t.admin, 'second@owner-a.test');
  await seedMembership(t.admin, a.org, second, owner);
  await write(a.org, (q) => q.query('delete from app.memberships where org_id = $1 and user_id = $2', [a.org, a.boss]));
  const left = await t.admin.query('select user_id from app.memberships where org_id = $1', [a.org]);
  assert.deepEqual(left.rows, [{ user_id: second }]);
});

test('the Owner check is deferred to commit, and an org deleted in the same transaction is exempt', async () => {
  const a = await world('owner-b');
  const newOwner = await seedUser(t.admin, 'new@owner-b.test');
  await write(a.org, async (q) => {
    await q.query('delete from app.memberships where org_id = $1 and user_id = $2', [a.org, a.boss]);
    await q.query('insert into app.memberships (org_id, user_id, role_id) values ($1, $2, $3)', [a.org, newOwner, owner]);
  });
  const doomed = await seedOrg(t.admin, { slug: 'owner-doomed' });
  await seedMembership(t.admin, doomed, newOwner, owner);
  await t.db.system('platform-console', async (q) => {
    await q.query('delete from app.memberships where org_id = $1', [doomed]);
    await q.query('delete from app.orgs where id = $1', [doomed]);
  });
});

test('policy_version: memberships, groups, grants, recorders and custom role permissions bump only their org', async () => {
  const a = await world('bump-a');
  const b = await world('bump-b');
  const bVersion = await policyVersion(t.admin, b.org);
  const steps = [
    async () => seedMembership(t.admin, a.org, await seedUser(t.admin, 'm@bump-a.test'), viewer),
    () => t.admin.query('insert into app.group_members (org_id, group_id, user_id) values ($1, $2, $3)', [a.org, a.group, a.boss]),
    () => t.admin.query(grantSql('recorder_id', "'recorder', $4"), [a.org, a.boss, viewer, a.recorder]),
    () => t.admin.query('update app.grants set revoked_at = now() where org_id = $1', [a.org]),
    async () => t.admin.query('update app.recorders set site_id = $1 where id = $2', [await seedSite(t.admin, a.org, 'Gate'), a.recorder]),
    () => seedRole(t.admin, { orgId: a.org, name: 'Night shift', perms: ['live.view'] }),
    () => t.admin.query('delete from app.grants where org_id = $1', [a.org]),
  ];
  for (const [i, step] of steps.entries()) {
    const before1 = await policyVersion(t.admin, a.org);
    await step();
    assert.equal(await policyVersion(t.admin, a.org), before1 + 1, `step ${i} bumps org A once`);
  }
  assert.equal(await policyVersion(t.admin, b.org), bVersion, 'org B never moved');
  const builtinBefore = [await policyVersion(t.admin, a.org), await policyVersion(t.admin, b.org)];
  await t.admin.query("insert into app.role_permissions (role_id, org_id, permission) values ($1, null, 'members.manage')", [viewer]);
  assert.deepEqual([await policyVersion(t.admin, a.org), await policyVersion(t.admin, b.org)], builtinBefore,
    'a built-in role change is the catalogue sync\'s business (platform_state), not an org bump');
});

test('a bump from a tenant request reaches the org even though nvr_app cannot update policy_version', async () => {
  const a = await world('bump-c');
  const someone = await seedUser(t.admin, 'someone@bump-c.test');
  const start = await policyVersion(t.admin, a.org);
  await write(a.org, (q) => q.query('insert into app.memberships (org_id, user_id, role_id) values ($1, $2, $3)', [a.org, someone, viewer]));
  assert.equal(await policyVersion(t.admin, a.org), start + 1);
  const direct = await failure(() => write(a.org, (q) => q.query('update app.orgs set policy_version = 99 where id = $1', [a.org])));
  assert.match(direct.message, /permission denied/);
});

test('users_read: you see the people of your visible orgs, and nobody else', async () => {
  const a = await world('people-a');
  const b = await world('people-b');
  const seen = await t.db.tenant({ userId: a.boss, orgIds: [a.org] }, async (q) => (await q.query('select id from app.users')).rows);
  assert.deepEqual(seen.map((r) => r.id), [a.boss]);
  const both = await t.db.tenant({ userId: a.boss, orgIds: [a.org, b.org] }, async (q) =>
    (await q.query('select count(*)::int n from app.users where id = any ($1)', [[a.boss, b.boss]])).rows[0].n);
  assert.equal(both, 2);
});

test('recorders.updated_at strictly increases, even twice in one transaction', async () => {
  const a = await world('touch-a');
  const stamps = await t.db.system('scheduler', async (q) => {
    const read = async () => BigInt((await q.query(`select (extract(epoch from updated_at) * 1000000)::bigint::text us
      from app.recorders where id = $1`, [a.recorder])).rows[0].us);
    const first = await read();
    await q.query("update app.recorders set name = 'One' where id = $1", [a.recorder]);
    const second = await read();
    await q.query("update app.recorders set name = 'Two' where id = $1", [a.recorder]);
    return [first, second, await read()];
  });
  assert.ok(stamps[0] < stamps[1] && stamps[1] < stamps[2], stamps.join(' < '));
});
