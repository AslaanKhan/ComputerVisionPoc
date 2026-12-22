// Review fixes (2026-12-22) to giving rights away (spec §7.3): only rights held through membership can be
// given (not rights that come from a grant, with its own limits), nobody grants themselves, a role or a
// grant above the caller's rights cannot be weakened or revoked, and a removed member's grants go with them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTenancyDb, makeOrg, actorFor, roleId, addMember } from './helpers/tenancy-fixture.js';
import { seedRole, seedUser, seedMembership } from './helpers/db-seed.js';
import { ORG_ROLES } from '../src/policy/roles.js';
import { createGrantsService } from '../src/tenancy/grants.js';
import { createMembersService } from '../src/tenancy/members.js';
import { createRolesService } from '../src/tenancy/roles.js';

let t; let w; let grants; let members; let roles;

before(async () => {
  t = await openTenancyDb();
  w = await makeOrg(t, 'review-biz', { plan: 'enterprise' });
  const deps = { db: t.db };
  grants = createGrantsService(deps);
  members = createMembersService(deps);
  roles = createRolesService(deps);
});
after(() => t.close());

const as = (org, userId) => actorFor(t, org, userId);

async function refused(fn) {
  try { await fn(); } catch (err) { return err; }
  assert.fail('expected a refusal');
}

const userGrant = async (userId, role, siteId = w.site) => t.admin.query(`insert into app.grants (org_id, subject_type,
    subject_user_id, resource_type, site_id, role_id, created_by) values ($1, 'user', $2, 'site', $3, $4, $5)
  returning id`, [w.org, userId, siteId, await roleId(t.admin, role), w.owner]).then((r) => r.rows[0].id);

/** A member whose own role is a custom one: viewer, plus the given permissions. */
async function customMember(email, extra) {
  const role = await seedRole(t.admin, { orgId: w.org, name: email, perms: [...ORG_ROLES.viewer.perms, ...extra] });
  const userId = await seedUser(t.admin, email);
  await seedMembership(t.admin, w.org, userId, role);
  return userId;
}

test('rights held only through a grant cannot be given away', async () => {
  const viewer = await addMember(t.admin, w.org, 'granted-admin@review-biz.test', 'viewer');
  await t.admin.query(`insert into app.grants (org_id, subject_type, subject_user_id, resource_type, role_id,
    created_by) values ($1, 'user', $2, 'org', $3, $4)`, [w.org, viewer, await roleId(t.admin, 'admin'), w.owner]);
  const target = await addMember(t.admin, w.org, 'target@review-biz.test', 'viewer');
  const err = await refused(async () => grants.create(await as(w.org, viewer), {
    subject: { type: 'user', id: target }, resource: { type: 'site', id: w.site },
    roleId: await roleId(t.admin, 'operator') }));
  assert.equal(err.code, 'ESCALATION');
  assert.match(err.message, /your own/i, 'a plain message');
});

test('nobody gives themselves a grant', async () => {
  const err = await refused(async () => grants.create(await as(w.org, w.admin), {
    subject: { type: 'user', id: w.admin }, resource: { type: 'site', id: w.site },
    roleId: await roleId(t.admin, 'viewer') }));
  assert.equal(err.code, 'VALIDATION');
});

test('removing permissions from a role needs those permissions too', async () => {
  const manager = await customMember('role-manager@review-biz.test', ['roles.manage']);
  const owner = await as(w.org, w.owner);
  const role = await roles.create(owner, { name: 'Desk', permissions: ['live.view', 'settings.write'] });
  const err = await refused(async () => roles.patch(await as(w.org, manager), role.id, { permissions: ['live.view'] }));
  assert.equal(err.code, 'ESCALATION');
  const ok = await roles.patch(await as(w.org, w.owner), role.id, { permissions: ['live.view'] });
  assert.deepEqual([...ok.permissions], ['live.view']);
});

test('revoking a grant needs the rights it carries', async () => {
  const manager = await customMember('grant-manager@review-biz.test', ['grants.manage']);
  const holder = await addMember(t.admin, w.org, 'holder@review-biz.test', 'viewer');
  const id = await userGrant(holder, 'operator');
  const err = await refused(async () => grants.revoke(await as(w.org, manager), id));
  assert.equal(err.code, 'ESCALATION');
  await grants.revoke(await as(w.org, w.admin), id);
});

test('removing a member revokes the grants made to them here', async () => {
  const leaver = await addMember(t.admin, w.org, 'leaver@review-biz.test', 'viewer');
  const id = await userGrant(leaver, 'live_only');
  await members.remove(await as(w.org, w.admin), leaver);
  const { rows: [row] } = await t.admin.query('select revoked_at from app.grants where id = $1', [id]);
  assert.ok(row.revoked_at, 'the direct grant is revoked, not left as a cross-org grant');
});
