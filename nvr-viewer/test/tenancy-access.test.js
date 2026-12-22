// The org, member and role services (T3.12, spec §7.3, §12.2-§12.3) on a real schema: no escalation, the
// last Owner, custom roles within the org's plan and the caller's own rights, feature gates per setting.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTenancyDb, makeOrg, actorFor, roleId, addMember, NOW } from './helpers/tenancy-fixture.js';
import { policyVersion } from './helpers/db-seed.js';
import { createOrgsService } from '../src/tenancy/orgs.js';
import { createMembersService } from '../src/tenancy/members.js';
import { createRolesService } from '../src/tenancy/roles.js';

let t; let w; let ent; let entries;
let orgs; let members; let roles;

before(async () => {
  t = await openTenancyDb();
  w = await makeOrg(t, 'acme');
  ent = await makeOrg(t, 'bigco', { plan: 'enterprise' });
  entries = [];
  const audit = { write: (entry) => { entries.push(entry); } };
  orgs = createOrgsService({ db: t.db, audit });
  members = createMembersService({ db: t.db, audit });
  roles = createRolesService({ db: t.db, audit });
});
after(() => t.close());

const as = (org, userId, options) => actorFor(t, org, userId, options);

/** Runs fn and returns the TenancyError it throws. */
async function refused(fn) {
  try { await fn(); } catch (err) { return err; }
  assert.fail('expected a refusal');
}

// ---- orgs ----

test('any member reads the org; a stranger gets NOT_FOUND', async () => {
  const org = await orgs.get(await as(w.org, w.viewer));
  assert.equal(org.id, w.org);
  assert.equal(org.slug, 'acme');
  assert.equal(org.plan, 'business');
  assert.deepEqual(org.security, {});
  const err = await refused(async () => orgs.get(await as(w.org, ent.viewer)));
  assert.equal(err.code, 'NOT_FOUND');
});

test('org patch needs org.settings, and each security key its own feature', async () => {
  const denied = await refused(async () => orgs.patch(await as(w.org, w.operator), { name: 'Nope' }));
  assert.equal(denied.code, 'PERMISSION_DENIED');
  // Business has require2fa but not the org IP allow list.
  const owner = await as(w.org, w.owner);
  const patched = await orgs.patch(owner, { name: 'Acme Ltd', security: { require2fa: true, sessionIdleHours: 8 } });
  assert.equal(patched.name, 'Acme Ltd');
  assert.deepEqual(patched.security, { require2fa: true, sessionIdleHours: 8 });
  const gated = await refused(() => orgs.patch(owner, { security: { ipAllowlist: ['10.0.0.0/8'] } }));
  assert.equal(gated.code, 'NOT_IN_PLAN');
  assert.equal(gated.details.feature, 'sharing.ipAllowlist');
  assert.equal(entries.at(-1).action, 'org.update');
});

test('an org can turn off the "support session started" emails (supportEmails, on unless false)', async () => {
  const owner = await as(w.org, w.owner);
  const off = await orgs.patch(owner, { security: { supportEmails: false } });
  assert.equal(off.security.supportEmails, false);
  const bad = await refused(() => orgs.patch(owner, { security: { supportEmails: 'no' } }));
  assert.equal(bad.code, 'VALIDATION');
  const back = await orgs.patch(owner, { security: { supportEmails: null } });
  assert.equal('supportEmails' in back.security, false, 'null goes back to the default (on)');
});

test('org patch needs a fresh sign-in (org.settings is sensitive)', async () => {
  const stale = await as(w.org, w.owner, { authAt: NOW - 3600e3 });
  const err = await refused(() => orgs.patch(stale, { name: 'Later' }));
  assert.equal(err.code, 'STEP_UP_REQUIRED');
});

test('the IP allow list: empty refused, own address required, null clears, and the policy version moves', async () => {
  const owner = { ...(await as(ent.org, ent.owner)), ctx: { now: NOW, ip: '10.1.2.3', requestId: 'r' } };
  assert.equal((await refused(() => orgs.patch(owner, { security: { ipAllowlist: [] } }))).code, 'VALIDATION');
  assert.equal((await refused(() => orgs.patch(owner, { security: { ipAllowlist: ['10.0.0.0/33'] } }))).code,
    'VALIDATION');
  const lockOut = await refused(() => orgs.patch(owner, { security: { ipAllowlist: ['192.168.0.0/16'] } }));
  assert.equal(lockOut.code, 'VALIDATION');
  const before = await policyVersion(t.admin, ent.org);
  const set = await orgs.patch(owner, { security: { ipAllowlist: ['10.0.0.0/8', '2001:db8::/32'] } });
  assert.deepEqual(set.security.ipAllowlist, ['10.0.0.0/8', '2001:db8::/32']);
  assert.equal(await policyVersion(t.admin, ent.org), before + 1);
  const cleared = await orgs.patch(owner, { security: { ipAllowlist: null } });
  assert.equal('ipAllowlist' in cleared.security, false);
});

test('org patch refuses unknown keys and an empty body', async () => {
  const owner = await as(w.org, w.owner);
  assert.equal((await refused(() => orgs.patch(owner, { plan: 'enterprise' }))).code, 'VALIDATION');
  assert.equal((await refused(() => orgs.patch(owner, {}))).code, 'VALIDATION');
  assert.equal((await refused(() => orgs.patch(owner, { security: { sessionIdleHours: 0 } }))).code, 'VALIDATION');
});

// ---- members ----

test('members list: needs members.read; names, roles, groups, status', async () => {
  const list = await members.list(await as(w.org, w.operator));
  const owner = list.find((m) => m.user.id === w.owner);
  assert.equal(owner.role.key, 'owner');
  assert.equal(owner.user.email, 'owner@acme.test');
  assert.equal(owner.status, 'active');
  assert.deepEqual(owner.groups, []);
  assert.ok(owner.joinedAt instanceof Date);
  assert.equal(list.length, 4);
  const denied = await refused(async () => members.list(await as(w.org, w.viewer)));
  assert.equal(denied.code, 'PERMISSION_DENIED');
});

test('an Admin cannot make an Owner, nor change an Owner; an Owner can', async () => {
  const admin = await as(w.org, w.admin);
  const ownerRole = await roleId(t.admin, 'owner');
  const up = await refused(() => members.patch(admin, w.viewer, { roleId: ownerRole }));
  assert.equal(up.code, 'ESCALATION');
  assert.ok(up.details.missing.includes('org.owner'));
  const viewerRole = await roleId(t.admin, 'viewer');
  const down = await refused(() => members.patch(admin, w.owner, { roleId: viewerRole }));
  assert.equal(down.code, 'ESCALATION');
  // An Admin can still move people at or below their own level.
  const moved = await members.patch(admin, w.viewer, { roleId: await roleId(t.admin, 'operator') });
  assert.equal(moved.role.key, 'operator');
  await members.patch(admin, w.viewer, { roleId: await roleId(t.admin, 'viewer') });

  const second = await addMember(t.admin, w.org, 'second-owner@acme.test', 'viewer');
  const made = await members.patch(await as(w.org, w.owner), second, { roleId: ownerRole });
  assert.equal(made.role.key, 'owner');
  assert.equal(entries.at(-1).action, 'member.update');
});

test('the last Owner cannot be demoted, suspended or removed', async () => {
  const solo = await makeOrg(t, 'solo');
  const owner = await as(solo.org, solo.owner);
  const demote = await refused(async () => members.patch(owner, solo.owner, { roleId: await roleId(t.admin, 'admin') }));
  assert.equal(demote.code, 'LAST_OWNER');
  assert.equal((await refused(() => members.patch(owner, solo.owner, { status: 'suspended' }))).code, 'LAST_OWNER');
  assert.equal((await refused(() => members.remove(owner, solo.owner))).code, 'LAST_OWNER');
});

test('an Owner may step down while another Owner remains, then not the last one', async () => {
  const pair = await makeOrg(t, 'pair');
  const other = await addMember(t.admin, pair.org, 'other-owner@pair.test', 'owner');
  const adminRole = await roleId(t.admin, 'admin');
  const stepped = await members.patch(await as(pair.org, pair.owner), pair.owner, { roleId: adminRole });
  assert.equal(stepped.role.key, 'admin');
  const last = await refused(async () => members.patch(await as(pair.org, other), other, { roleId: adminRole }));
  assert.equal(last.code, 'LAST_OWNER');
});

test('removing members: members.manage for others, anyone may leave', async () => {
  const leaver = await addMember(t.admin, w.org, 'leaver@acme.test', 'viewer');
  await members.remove(await as(w.org, leaver), leaver);
  const left = await t.admin.query('select 1 from app.memberships where org_id = $1 and user_id = $2', [w.org, leaver]);
  assert.equal(left.rows.length, 0);
  const denied = await refused(async () => members.remove(await as(w.org, w.viewer), w.operator));
  assert.equal(denied.code, 'PERMISSION_DENIED');
  const gone = await addMember(t.admin, w.org, 'gone@acme.test', 'viewer');
  await members.remove(await as(w.org, w.admin), gone);
  assert.equal(entries.at(-1).action, 'member.remove');
  const missing = await refused(async () => members.remove(await as(w.org, w.admin), gone));
  assert.equal(missing.code, 'NOT_FOUND');
});

test('a removed member\'s own grants here are revoked, so they cannot turn into cross-org grants', async () => {
  const holder = await addMember(t.admin, w.org, 'holder@acme.test', 'viewer');
  const viewerRole = await roleId(t.admin, 'viewer');
  await t.admin.query(`insert into app.grants (org_id, subject_type, subject_user_id, role_id, created_by, resource_type)
    values ($1, 'user', $2, $3, $4, 'org')`, [w.org, holder, viewerRole, w.admin]);
  await members.remove(await as(w.org, w.admin), holder);
  const { rows } = await t.admin.query(
    'select revoked_at, revoked_by from app.grants where org_id = $1 and subject_user_id = $2', [w.org, holder]);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].revoked_at, 'the grant is revoked');
  assert.equal(rows[0].revoked_by, w.admin);
});

test('a member of another org is not found here', async () => {
  const err = await refused(async () => members.patch(await as(w.org, w.owner), ent.viewer, { status: 'suspended' }));
  assert.equal(err.code, 'NOT_FOUND');
});

// ---- roles ----

test('roles list: built-ins and the org\'s own, with permissions', async () => {
  const list = await roles.list(await as(w.org, w.operator));
  const viewer = list.find((r) => r.key === 'viewer');
  assert.equal(viewer.builtin, true);
  assert.ok(viewer.permissions.includes('live.view'));
  assert.equal(list.some((r) => r.builtin === false && r.orgId && r.orgId !== w.org), false);
});

test('custom roles: within the plan and the caller\'s own rights', async () => {
  const admin = await as(w.org, w.admin);
  const role = await roles.create(admin, { name: 'Night desk', permissions: ['recorders.read', 'live.view'] });
  assert.equal(role.builtin, false);
  assert.deepEqual([...role.permissions].sort(), ['live.view', 'recorders.read']);
  const owner = await refused(() => roles.create(admin, { name: 'Sneaky', permissions: ['org.owner'] }));
  assert.equal(owner.code, 'ESCALATION');
  const plan = await refused(() => roles.create(admin, { name: 'Lab', permissions: ['lab.use'] }));
  assert.equal(plan.code, 'NOT_ENTITLED');
  assert.deepEqual(plan.details.permissions, ['lab.use']);
  const dup = await refused(() => roles.create(admin, { name: 'Night desk', permissions: ['live.view'] }));
  assert.equal(dup.code, 'NAME_TAKEN');
  const unknown = await refused(() => roles.create(admin, { name: 'X', permissions: ['platform.orgs.read'] }));
  assert.equal(unknown.code, 'VALIDATION');
  const denied = await refused(async () => roles.create(await as(w.org, w.operator), { name: 'Op', permissions: [] }));
  assert.equal(denied.code, 'PERMISSION_DENIED');
});

test('role patch: built-ins refused, If-Match checked, only added permissions must be held', async () => {
  const admin = await as(w.org, w.admin);
  const builtin = await refused(async () => roles.patch(admin, await roleId(t.admin, 'viewer'), { name: 'Mine' }));
  assert.equal(builtin.code, 'BUILTIN_ROLE');
  const role = await roles.create(admin, { name: 'Patchable', permissions: ['live.view'] });
  const before = await policyVersion(t.admin, w.org);
  const patched = await roles.patch(admin, role.id, { permissions: ['live.view', 'live.hd'] },
    { ifMatch: role.updatedAt });
  assert.deepEqual([...patched.permissions].sort(), ['live.hd', 'live.view']);
  assert.notEqual(patched.updatedAt, role.updatedAt);
  assert.ok(await policyVersion(t.admin, w.org) > before);
  const stale = await refused(() => roles.patch(admin, role.id, { name: 'Again' }, { ifMatch: role.updatedAt }));
  assert.equal(stale.code, 'STALE');
  const up = await refused(() => roles.patch(admin, role.id, { permissions: ['billing.manage'] }));
  assert.equal(up.code, 'ESCALATION');
  const other = await refused(async () => roles.patch(await as(ent.org, ent.owner), role.id, { name: 'Theirs' }));
  assert.equal(other.code, 'NOT_FOUND');
});

test('role delete: refused while in use, with counts; history does not block it', async () => {
  const admin = await as(w.org, w.admin);
  const role = await roles.create(admin, { name: 'Temporary', permissions: ['live.view'] });
  const holder = await addMember(t.admin, w.org, 'temp@acme.test', 'viewer');
  await members.patch(admin, holder, { roleId: role.id });
  const inUse = await refused(() => roles.remove(admin, role.id));
  assert.equal(inUse.code, 'ROLE_IN_USE');
  assert.deepEqual(inUse.details, { members: 1, grants: 0, invitations: 0 });
  await members.patch(admin, holder, { roleId: await roleId(t.admin, 'viewer') });
  // A revoked grant with the role is history, not use.
  await t.admin.query(`insert into app.grants (org_id, subject_type, subject_user_id, resource_type, role_id,
    created_by, revoked_at) values ($1, 'user', $2, 'org', $3, $2, now())`, [w.org, holder, role.id]);
  await roles.remove(admin, role.id);
  const left = await t.admin.query('select 1 from app.roles where id = $1', [role.id]);
  assert.equal(left.rows.length, 0);
  assert.equal(entries.at(-1).action, 'role.delete');
});
