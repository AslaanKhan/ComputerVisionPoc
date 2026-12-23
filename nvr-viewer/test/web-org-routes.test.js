// The org management routes of the DB lane (spec §12.2, §12.3, §12.9) over HTTP, behind the real access
// layer and request contexts, with signed-in users on a PGlite database: org, members, roles, sites,
// groups, grants, "shared with me", the audit log and its CSV export, and the catalogues.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openIdentityApp } from './helpers/identity-app.js';
import { roleId } from './helpers/tenancy-fixture.js';
import { seedOrg, seedSite, seedRecorder, seedCamera, seedMembership } from './helpers/db-seed.js';
import { createAudit } from '../src/audit/audit.js';
import { createAuditLog } from '../src/audit/query.js';
import { createOrgsService } from '../src/tenancy/orgs.js';
import { createMembersService } from '../src/tenancy/members.js';
import { createRolesService } from '../src/tenancy/roles.js';
import { createSitesService } from '../src/tenancy/sites.js';
import { createGroupsService } from '../src/tenancy/groups.js';
import { createGrantsService } from '../src/tenancy/grants.js';
import { createSharedWithMe } from '../src/tenancy/shared.js';
import { createMfaSummary } from '../src/identity/mfa-summary.js';
import { orgRoutes } from '../src/web/org-routes.js';
import { memberRoutes } from '../src/web/member-routes.js';
import { roleRoutes } from '../src/web/role-routes.js';
import { siteRoutes } from '../src/web/site-routes.js';
import { groupRoutes } from '../src/web/group-routes.js';
import { grantRoutes } from '../src/web/grant-routes.js';
import { auditRoutes } from '../src/web/audit-routes.js';
import { permissionRoutes } from '../src/web/permission-routes.js';
import { createUsageService } from '../src/tenancy/usage.js';
import { usageRoutes } from '../src/web/usage-routes.js';

let app; let org; let owner; let viewer; let ownerC; let viewerC; let platformCalls;

/** Every route of the lane, wired as lane A will wire them in app.js. */
function laneRoutes({ t }) {
  const audit = createAudit({ db: t.db });
  const deps = { db: t.db, audit };
  platformCalls = [];
  return [
    ...orgRoutes({ orgs: createOrgsService(deps) }),
    ...memberRoutes({ members: createMembersService(deps), mfaSummary: createMfaSummary({ sys: t.systemFor('src/identity/mfa-summary.js') }) }),
    ...roleRoutes({ roles: createRolesService(deps) }),
    ...siteRoutes({ sites: createSitesService(deps) }),
    ...groupRoutes({ groups: createGroupsService(deps) }),
    ...grantRoutes({ grants: createGrantsService(deps), shared: createSharedWithMe({ db: t.db }) }),
    ...auditRoutes({ auditLog: createAuditLog({ db: t.db, audit }),
      platformAudit: { list: async (actor, filters) => { platformCalls.push({ actor, filters }); return { items: [], nextCursor: null }; } } }),
    ...usageRoutes({ usage: createUsageService(deps) }),
    ...permissionRoutes(),
  ];
}

/** Signed in; staff finish the sign-in with their second factor (the helper's recovery code). */
const signedIn = (email) => app.signIn(email);

before(async () => {
  app = await openIdentityApp({ extraRoutes: laneRoutes });
  owner = await app.addUser('owner@home.test', { member: true });
  org = (await app.t.admin.query("select id from app.orgs where slug = 'home'")).rows[0].id;
  viewer = await app.addUser('viewer@home.test');
  await seedMembership(app.t.admin, org, viewer, await roleId(app.t.admin, 'viewer'));
  ownerC = await signedIn('owner@home.test');
  viewerC = await signedIn('viewer@home.test');
});
after(() => app.close());

const o = (rest = '') => `/api/orgs/${org}${rest}`;

test('the org: read by a member, patched with org.settings (supportEmails too); another org is 404', async () => {
  const got = await viewerC.call('GET', o());
  assert.equal(got.status, 200);
  assert.deepEqual(Object.keys(got.body.data).sort(), ['id', 'kind', 'name', 'parent', 'plan', 'security', 'slug', 'status']);
  const patched = await ownerC.call('PATCH', o(), { name: 'Home Ltd', security: { supportEmails: false } });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.data.name, 'Home Ltd');
  assert.equal(patched.body.data.security.supportEmails, false);
  assert.equal((await viewerC.call('PATCH', o(), { name: 'Mine' })).status, 403);
  const other = await seedOrg(app.t.admin, { slug: 'elsewhere' });
  assert.equal((await ownerC.call('GET', `/api/orgs/${other}`)).body.code, 'NOT_FOUND');
  assert.equal((await ownerC.call('PATCH', o(), { bogus: 1 })).body.code, 'VALIDATION');
});

test('usage: what the org uses of each limit now; a viewer without members.read and another org are refused', async () => {
  const count = async (sql) => Number((await app.t.admin.query(sql, [org])).rows[0].n);
  const got = await ownerC.call('GET', o('/usage'));
  assert.equal(got.status, 200, JSON.stringify(got.body));
  const { used } = got.body.data;
  assert.equal(used['limit.recorders'], await count('select count(*) as n from app.recorders where org_id = $1'));
  assert.equal(used['limit.members'], await count("select count(*) as n from app.memberships where org_id = $1 and status = 'active'"));
  assert.ok(used['limit.members'] >= 2);
  assert.equal(used['limit.exportMinutesMonth'], 0);
  assert.equal(used['limit.storageGb'], 0);
  assert.equal(Object.hasOwn(used, 'limit.customerOrgs'), false, 'not visible from the org, so never shown as 0');
  assert.equal((await viewerC.call('GET', o('/usage'))).status, 403);
  const other = await seedOrg(app.t.admin, { slug: 'usage-elsewhere' });
  assert.equal((await ownerC.call('GET', `/api/orgs/${other}/usage`)).status, 404);
});

test('members: the UI shape with mfa and lastActiveAt; a role change; the last Owner stays', async () => {
  const list = await ownerC.call('GET', o('/members'));
  assert.equal(list.status, 200);
  const me = list.body.data.find((m) => m.user.id === owner);
  assert.deepEqual(Object.keys(me).sort(), ['groups', 'joinedAt', 'lastActiveAt', 'mfa', 'role', 'status', 'user']);
  assert.equal(me.mfa, false);
  assert.match(String(me.lastActiveAt), /^\d{4}-\d{2}-\d{2}T/, 'the owner, signed in, was active');
  assert.equal(me.role.key, 'owner');
  const changed = await ownerC.call('PATCH', o(`/members/${viewer}`), { roleId: await roleId(app.t.admin, 'operator') });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.data.role.key, 'operator');
  assert.equal(changed.body.data.mfa, false);
  await ownerC.call('PATCH', o(`/members/${viewer}`), { roleId: await roleId(app.t.admin, 'viewer') });
  const last = await ownerC.call('DELETE', o(`/members/${owner}`));
  assert.equal(last.status, 409);
  assert.equal(last.body.code, 'LAST_OWNER');
});

test('members and roles lists: also for whoever manages sharing or groups (their pickers need them)', async () => {
  const roleWith = async (name, permissions) => {
    const made = await ownerC.call('POST', o('/roles'), { name, permissions });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body.data.id;
  };
  const sharer = await app.addUser('sharer@home.test');
  await seedMembership(app.t.admin, org, sharer, await roleWith('Sharing only', ['grants.manage', 'live.view']));
  const grouper = await app.addUser('grouper@home.test');
  await seedMembership(app.t.admin, org, grouper, await roleWith('Groups only', ['groups.manage', 'live.view']));
  const watcher = await app.addUser('watcher@home.test');
  await seedMembership(app.t.admin, org, watcher, await roleWith('Watch only', ['live.view']));
  for (const email of ['sharer@home.test', 'grouper@home.test']) {
    const c = await signedIn(email);
    assert.equal((await c.call('GET', o('/members'))).status, 200, email);
    assert.equal((await c.call('GET', o('/roles'))).status, 200, email);
  }
  const w = await signedIn('watcher@home.test');
  assert.equal((await w.call('GET', o('/members'))).status, 403);
  assert.equal((await w.call('GET', o('/roles'))).status, 403);
});

test('roles: create, If-Match on change (STALE), ROLE_IN_USE with counts, delete', async () => {
  const made = await ownerC.call('POST', o('/roles'), { name: 'Guard', description: 'Night shift', permissions: ['live.view', 'recorders.read'] });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const role = made.body.data;
  const stale = await ownerC.call('PATCH', o(`/roles/${role.id}`), { name: 'Guards' }, { 'If-Match': '2000-01-01T00:00:00.000Z' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'STALE');
  const fresh = await ownerC.call('PATCH', o(`/roles/${role.id}`), { name: 'Guards' }, { 'If-Match': role.updatedAt });
  assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
  const listed = (await ownerC.call('GET', o('/roles'))).body.data;
  assert.ok(listed.some((r) => r.id === role.id && r.name === 'Guards'));
  assert.ok(listed.some((r) => r.key === 'owner' && r.builtin === true));

  await ownerC.call('PATCH', o(`/members/${viewer}`), { roleId: role.id });
  const inUse = await ownerC.call('DELETE', o(`/roles/${role.id}`));
  assert.equal(inUse.status, 409);
  assert.equal(inUse.body.code, 'ROLE_IN_USE');
  assert.deepEqual(inUse.body.details, { members: 1, grants: 0, invitations: 0 });
  await ownerC.call('PATCH', o(`/members/${viewer}`), { roleId: await roleId(app.t.admin, 'viewer') });
  assert.equal((await ownerC.call('DELETE', o(`/roles/${role.id}`))).status, 204);
  assert.equal((await viewerC.call('POST', o('/roles'), { name: 'Mine', permissions: [] })).body.code, 'PERMISSION_DENIED');
});

test('sites: create (201), a taken name (409), patch, delete (204)', async () => {
  const made = await ownerC.call('POST', o('/sites'), { name: 'Warehouse', timezone: 'Asia/Kolkata' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal((await ownerC.call('POST', o('/sites'), { name: 'Warehouse', timezone: 'Asia/Kolkata' })).body.code, 'NAME_TAKEN');
  const patched = await ownerC.call('PATCH', o(`/sites/${made.body.data.id}`), { address: '1 Dock Road' });
  assert.equal(patched.body.data.address, '1 Dock Road');
  const list = await ownerC.call('GET', o('/sites'));
  assert.ok(list.body.data.some((s) => s.name === 'Warehouse' && s.recorderCount === 0));
  assert.equal((await ownerC.call('DELETE', o(`/sites/${made.body.data.id}`))).status, 204);
});

test('groups: create, set members, and the members list names them', async () => {
  const made = await ownerC.call('POST', o('/groups'), { name: 'Night team' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = made.body.data.id;
  const set = await ownerC.call('PUT', o(`/groups/${id}/members`), { userIds: [viewer] });
  assert.deepEqual(set.body.data, { id, userIds: [viewer] });
  const groups = (await ownerC.call('GET', o('/groups'))).body.data;
  assert.equal(groups.find((g) => g.id === id).memberCount, 1);
  const member = (await ownerC.call('GET', o('/members'))).body.data.find((m) => m.user.id === viewer);
  assert.deepEqual(member.groups, [{ id, name: 'Night team' }]);
  assert.equal((await ownerC.call('PATCH', o(`/groups/${id}`), { name: 'Nights' })).body.data.name, 'Nights');
  assert.equal((await ownerC.call('DELETE', o(`/groups/${id}`))).status, 204);
});

test('grants: give, list by resource, revoke; and another org\'s share shows under /api/me/shared', async () => {
  const site = await seedSite(app.t.admin, org, 'Gate');
  const rec = await seedRecorder(app.t.admin, org, site, { publicId: 'a7a7a7a7' });
  await seedCamera(app.t.admin, org, rec, 1);
  await seedCamera(app.t.admin, org, rec, 2);
  const viewerRole = await roleId(app.t.admin, 'viewer');
  const given = await ownerC.call('POST', o('/grants'), { subject: { type: 'user', id: viewer }, resource: { type: 'site', id: site }, roleId: viewerRole });
  assert.equal(given.status, 201, JSON.stringify(given.body));
  const listed = await ownerC.call('GET', o(`/grants?resource=site:${site}`));
  assert.ok(listed.body.data.some((g) => g.id === given.body.data.id));
  assert.equal((await ownerC.call('GET', o('/grants?resource=nonsense'))).body.code, 'VALIDATION');
  assert.equal((await ownerC.call('DELETE', o(`/grants/${given.body.data.id}`))).status, 204);

  // A person of another org, shared one recorder of this one.
  const away = await seedOrg(app.t.admin, { slug: 'away', plan: 'business' });
  const guest = await app.addUser('guest@away.test');
  await seedMembership(app.t.admin, away, guest, await roleId(app.t.admin, 'owner'));
  const guestC = await signedIn('guest@away.test');
  assert.deepEqual((await guestC.call('GET', '/api/me/shared')).body.data, []);
  await app.t.admin.query(`insert into app.grants (org_id, subject_type, subject_user_id, resource_type, recorder_id, role_id, created_by)
    values ($1, 'user', $2, 'recorder', $3, $4, $5)`, [org, guest, rec, viewerRole, owner]);
  const shared = (await guestC.call('GET', '/api/me/shared')).body.data;
  assert.equal(shared.length, 1);
  assert.equal(shared[0].org.id, org);
  assert.deepEqual(shared[0].recorders.map((r) => [r.id, r.cameras]), [['a7a7a7a7', [1, 2]]]);
  assert.deepEqual((await ownerC.call('GET', '/api/me/shared')).body.data, [], 'nothing of its own org');
});

test('audit: the org log pages with the UI shape; the CSV export needs audit.export', async () => {
  const page = await ownerC.call('GET', o('/audit?action=org.&actor='));
  assert.equal(page.status, 200, JSON.stringify(page.body));
  const item = page.body.data.items.find((i) => i.action === 'org.update');
  assert.ok(item);
  assert.equal(item.outcome, 'success');
  assert.ok('nextCursor' in page.body.data);
  assert.equal((await viewerC.call('GET', o('/audit'))).status, 403);
  const range = `from=${new Date(Date.now() - 86400e3).toISOString()}&to=${new Date(Date.now() + 86400e3).toISOString()}`;
  const notInPlan = await ownerC.call('GET', o(`/audit/export?${range}`));
  assert.equal(notInPlan.status, 403);
  assert.equal(notInPlan.body.code, 'NOT_IN_PLAN');

  await app.t.admin.query("update app.orgs set plan_key = 'enterprise' where id = $1", [org]);
  const res = await fetch(`${app.base}${o(`/audit/export?${range}`)}`, {
    headers: { Origin: app.base, Cookie: [...ownerC.jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/csv/);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="audit-home-\d{8}-\d{8}\.csv"/);
  const csv = await res.text();
  assert.match(csv, /^at,actor_kind,/);
  assert.match(csv, /org\.update/);
  const tooLong = await ownerC.call('GET', o('/audit/export?from=2026-01-01T00:00:00Z&to=2026-03-01T00:00:00Z'));
  assert.equal(tooLong.body.code, 'VALIDATION');
  await app.t.admin.query("update app.orgs set plan_key = 'business' where id = $1", [org]);
});

test('the platform audit route needs platform.audit.read', async () => {
  const res = await ownerC.call('GET', '/api/platform/audit?action=org.');
  assert.equal(res.status, 403);
  assert.equal(platformCalls.length, 0);
  await app.addUser('staff@platform.test', { staff: 'auditor' });
  const staffC = await signedIn('staff@platform.test');
  const ok = await staffC.call('GET', '/api/platform/audit?action=org.&cursor=');
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(platformCalls.at(-1).filters, { action: 'org.' });
});

test('the catalogues: permissions with description and entitled; features without platform-only ones', async () => {
  const perms = (await viewerC.call('GET', '/api/permissions')).body.data;
  const audit = perms.find((p) => p.key === 'audit.read');
  assert.deepEqual(Object.keys(audit).sort(), ['description', 'entitled', 'feature', 'key', 'level', 'sensitive', 'write']);
  assert.equal(typeof audit.description, 'string');
  assert.ok(perms.every((p) => !p.key.startsWith('platform.')));
  assert.ok(!perms.some((p) => p.key === 'lab.use'), 'the AI lab is platform-only: not offered to a business org');
  assert.equal(perms.find((p) => p.key === 'live.view').entitled, true);
  const features = (await viewerC.call('GET', '/api/features')).body.data;
  assert.ok(features.some((f) => f.key === 'settings.writeCpplus' && f.requires.includes('settings.write')));
  assert.ok(!features.some((f) => f.key === 'ai.lab'));
});

/** The one VALIDATION shape (§12.9): details.issues, each {path, message} with a non-empty message. */
function assertIssues(res, path) {
  assert.equal(res.status, 400, JSON.stringify(res.body));
  assert.equal(res.body.code, 'VALIDATION');
  const { issues } = res.body.details;
  assert.ok(Array.isArray(issues) && issues.length > 0, JSON.stringify(res.body));
  for (const i of issues) {
    assert.equal(typeof i.path, 'string');
    assert.ok(typeof i.message === 'string' && i.message.length > 0);
  }
  assert.ok(issues.some((i) => i.path === path), `an issue at "${path}": ${JSON.stringify(issues)}`);
}

test('every VALIDATION answers details.issues [{path, message}]', async () => {
  assertIssues(await ownerC.call('POST', o('/sites'), [1, 2]), '');
  assertIssues(await ownerC.call('POST', o('/sites'), { name: '', timezone: 'Asia/Kolkata' }), 'name');
  const site = await seedSite(app.t.admin, org, 'Issues');
  const subject = { type: 'user', id: viewer };
  const resource = { type: 'site', id: site };
  assertIssues(await ownerC.call('POST', o('/grants'), { subject, resource, roleId: '00000000-0000-4000-8000-000000000000' }), 'roleId');
  assertIssues(await ownerC.call('POST', o('/grants'), { subject, resource, roleId: await roleId(app.t.admin, 'viewer'),
    validFrom: '2027-02-01T00:00:00Z', validUntil: '2027-01-01T00:00:00Z' }), 'validUntil');
  assertIssues(await ownerC.call('POST', o('/grants'), { subject: { type: 'org', id: org }, resource, roleId: await roleId(app.t.admin, 'viewer') }), 'subject');
  assertIssues(await ownerC.call('GET', o('/grants?resource=nonsense')), 'resource');
  assertIssues(await ownerC.call('GET', o('/audit?cursor=nonsense')), 'cursor');
  assertIssues(await ownerC.call('PATCH', o(`/members/${viewer}`), { roleId: '00000000-0000-4000-8000-000000000000' }), 'roleId');
});

test('a VALIDATION thrown without a field still carries one issue, at the top level', async () => {
  const { TenancyError, invalid } = await import('../src/tenancy/errors.js');
  assert.deepEqual(new TenancyError('VALIDATION').details, { issues: [{ path: '', message: 'Some details are not valid.' }] });
  assert.deepEqual(invalid('name', 'Too long.').details, { issues: [{ path: 'name', message: 'Too long.' }] });
  assert.equal(new TenancyError('STALE').details, undefined);
});
