// Giving access to people and groups already here (src/tenancy/access.js), and "See what they see"
// (effective-access.js), with their routes: a role change, new grants and the grants they replace in one
// transaction; the same refusals as one at a time; the list agrees with can().
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { actorFor, addMember, makeOrg, openTenancyDb, roleId } from './helpers/tenancy-fixture.js';
import { callRoute } from './helpers/route-call.js';
import { createAccessService } from '../src/tenancy/access.js';
import { createEffectiveAccess } from '../src/tenancy/effective-access.js';
import { createGroupsService } from '../src/tenancy/groups.js';
import { createAudit } from '../src/audit/audit.js';
import { accessRoutes } from '../src/web/access-routes.js';
import { can } from '../src/policy/can.js';

let t; let w; let access; let effective; let R; let routes;
let n = 0;

before(async () => {
  t = await openTenancyDb();
  w = await makeOrg(t, 'give', { plan: 'enterprise' });
  const deps = { db: t.db, audit: createAudit({ db: t.db }) };
  access = createAccessService(deps);
  effective = createEffectiveAccess(deps);
  routes = accessRoutes({ access, effective });
  R = Object.fromEntries(await Promise.all(['owner', 'admin', 'viewer', 'guard', 'live_only', 'live_recordings', 'places_only']
    .map(async (k) => [k, await roleId(t.admin, k)])));
});
after(() => t.close());

async function refused(fn) {
  try { await fn(); } catch (err) { return err; }
  assert.fail('expected a refusal');
}
const as = (userId, org = w) => actorFor(t, org.org, userId);
const person = () => addMember(t.admin, w.org, `p${n += 1}@give.test`, 'viewer');
const cam = (i, extra) => ({ resource: { type: 'camera', id: w.cameras[i] }, ...extra });
const user = (id) => ({ type: 'user', id });
const active = async (id) => (await t.admin.query('select id from app.grants where subject_user_id = $1 and revoked_at is null', [id])).rows.map((r) => r.id);
const memberRole = async (id) => (await t.admin.query('select role_id from app.memberships where user_id = $1 and org_id = $2', [id, w.org])).rows[0].role_id;

test('a member limited to chosen cameras in one go: the role, the grants, one audit row for the whole', async () => {
  const id = await person();
  const out = await access.give(await as(w.admin), { subject: user(id), roleId: R.places_only,
    access: [cam(0, { roleId: R.live_only }), cam(1, { permissions: ['recorders.read', 'live.view', 'playback.view'] })] });
  assert.deepEqual([out.added, out.revoked, out.grants.length], [2, 0, 2]);
  assert.equal(await memberRole(id), R.places_only);
  assert.ok(out.grants.some((g) => g.role.name === 'Live, recordings'));
  const { rows } = await t.admin.query("select details from app.audit_events where action = 'access.give' and resource_id = $1", [id]);
  assert.deepEqual(rows.map((r) => r.details), [{ roleId: R.places_only, added: 2, revoked: 0 }]);
});

test('replacing: the old grants go and the new ones come, or neither', async () => {
  const id = await person();
  await access.give(await as(w.admin), { subject: user(id), access: [cam(0, { roleId: R.live_only }), cam(1, { roleId: R.live_only })] });
  const before = await active(id);
  // The last place is above an Admin's rights: nothing of it happens, the role change included.
  const err = await refused(async () => access.give(await as(w.admin), { subject: user(id), roleId: R.places_only, revoke: before,
    access: [cam(0, { roleId: R.guard }), cam(1, { roleId: R.owner })] }));
  assert.equal(err.code, 'ESCALATION');
  assert.deepEqual((await active(id)).sort(), [...before].sort());
  assert.equal(await memberRole(id), R.viewer);
  const out = await access.give(await as(w.admin), { subject: user(id), revoke: before, access: [cam(0, { roleId: R.guard })] });
  assert.deepEqual(out.grants.map((g) => g.role.name), ['Guard']);
  const stale = await refused(async () => access.give(await as(w.admin), { subject: user(id), revoke: before }));
  assert.equal(stale.code, 'STALE');
});

test('refusals: an Owner above, oneself, a group\'s role, someone outside, another org\'s place, nothing to do', async () => {
  const admin = await as(w.admin);
  const give = (input) => refused(() => access.give(admin, input));
  assert.equal((await give({ subject: user(w.owner), roleId: R.places_only })).code, 'ESCALATION');
  assert.equal((await give({ subject: user(w.admin), access: [cam(0, { roleId: R.guard })] })).code, 'VALIDATION');
  const other = await makeOrg(t, 'give-other');
  assert.equal((await give({ subject: user(other.viewer), access: [cam(0, { roleId: R.guard })] })).code, 'NOT_FOUND');
  assert.equal((await give({ subject: user(w.viewer), access: [{ resource: { type: 'site', id: other.site }, roleId: R.guard }] })).code, 'NOT_FOUND');
  const { rows: [group] } = await t.admin.query("insert into app.groups (org_id, name) values ($1, 'Night') returning id", [w.org]);
  assert.equal((await give({ subject: { type: 'group', id: group.id }, roleId: R.viewer })).code, 'VALIDATION');
  assert.equal((await give({ subject: user(w.viewer) })).code, 'VALIDATION');
  assert.equal((await refused(async () => access.give(await as(w.operator), { subject: user(w.viewer), access: [cam(0, { roleId: R.live_only })] }))).code, 'PERMISSION_DENIED');
});

test('a plan without custom roles: an exact role still works; anything else is refused in plain words', async () => {
  const pro = await makeOrg(t, 'give-pro', { plan: 'business' });
  const actor = await as(pro.admin, pro);
  const without = { ...actor, snapshot: { ...actor.snapshot, entitlements: new Map([...actor.snapshot.entitlements, ['roles.custom', { enabled: false, source: 'plan' }]]) } };
  const place = (permissions) => ({ subject: user(pro.viewer), access: [{ resource: { type: 'camera', id: pro.cameras[0] }, permissions }] });
  const ok = await access.give(without, place(['recorders.read', 'live.view', 'live.audio']));
  assert.equal(ok.grants[0].role.name, 'Live only');
  const err = await refused(() => access.give(without, place(['recorders.read', 'live.view', 'ptz.control'])));
  assert.deepEqual([err.code, err.status], ['NO_MATCHING_ROLE', 403]);
  assert.match(err.message, /Choose one of the roles instead/);
});

test('places: what may be chosen, by the ids grants use; not without grants.manage', async () => {
  const p = await access.places(await as(w.admin));
  assert.ok(p.sites.some((s) => s.id === w.site));
  assert.deepEqual(p.recorders.map((r) => [r.id, r.siteId]), [[w.recorder, w.site]]);
  assert.deepEqual(p.cameras.map((c) => [c.id, c.cameraNo, c.recorderId]), w.cameras.map((id, i) => [id, i + 1, w.recorder]));
  assert.equal((await refused(async () => access.places(await as(w.viewer)))).code, 'PERMISSION_DENIED');
});

test('see what they see: the role, shares and groups, with limits, as can() has it', async () => {
  const id = await person();
  const admin = await as(w.admin);
  const groups = createGroupsService({ db: t.db });
  const night = await groups.create(admin, { name: 'Night shift' });
  await groups.setMembers(admin, night.id, { userIds: [id] });
  const daily = (from, to) => ({ tz: 'UTC', windows: [{ days: [1, 2, 3, 4, 5, 6, 7], from, to }] }); // NOW is 06:30 UTC
  await access.give(admin, { subject: user(id), roleId: R.places_only, access: [cam(0, { roleId: R.live_only, playbackMaxDays: 7 })] });
  await access.give(admin, { subject: { type: 'group', id: night.id }, access: [
    cam(0, { roleId: R.guard, schedule: daily('20:00', '23:00') }),
    { resource: { type: 'recorder', id: w.recorder }, roleId: R.live_recordings, schedule: daily('06:00', '08:00') }] });

  const seen = await effective.show(admin, id);

  assert.equal(seen.role.name, 'Chosen places only');
  assert.deepEqual(seen.groups.map((g) => g.name), ['Night shift']);
  assert.deepEqual(seen.places.map((p) => p.resource.type), ['recorder', 'camera'], 'nothing across the org');
  const camera = seen.places[1];
  assert.deepEqual(camera.from.map((f) => [f.kind, f.role.name, f.on.type, f.state]).sort(), [
    ['group', 'Guard', 'camera', 'outside_hours'], ['group', 'Live and recordings', 'recorder', 'working'], ['share', 'Live only', 'camera', 'working']]);
  assert.equal(camera.from.find((f) => f.kind === 'share').playbackMaxDays, 7);
  assert.equal(camera.permissions.includes('ptz.control'), false, 'the Guard share is outside its hours');
  const them = await as(id);
  for (const perm of ['live.view', 'live.hd', 'live.audio', 'playback.view', 'ptz.control', 'exports.create']) {
    const allowed = can(them.principal, perm, { type: 'camera', orgId: w.org, cameraId: w.cameras[0] }, them.ctx, them.snapshot).allow;
    assert.equal(camera.permissions.includes(perm), allowed, perm);
  }
});

test('see what they see: an org role shows on everything; a suspended member has nothing; who may look', async () => {
  const admin = await as(w.admin);
  const seen = await effective.show(admin, w.viewer);
  assert.deepEqual([seen.places[0].resource.type, seen.places[0].from[0].kind, seen.places[0].from[0].name], ['org', 'role', 'Viewer']);
  const id = await person();
  await access.give(admin, { subject: user(id), access: [cam(0, { roleId: R.guard })] });
  await t.admin.query("update app.memberships set status = 'suspended' where user_id = $1", [id]);
  assert.deepEqual((await effective.show(admin, id)).places, []);
  assert.equal((await refused(async () => effective.show(await as(w.viewer), id))).code, 'PERMISSION_DENIED');
  const other = await makeOrg(t, 'give-other2');
  assert.equal((await refused(() => effective.show(admin, other.viewer))).code, 'NOT_FOUND');
});

test('the routes: their permissions, answers and refusals', async () => {
  const actor = await as(w.admin);
  const context = { principal: actor.principal, snap: actor.snapshot, policyCtx: actor.ctx };
  const base = `/api/orgs/${w.org}`;
  assert.deepEqual(routes.map((r) => [r.method, r.access.perm]), [['POST', 'grants.manage'], ['GET', 'grants.manage'], ['GET', 'members.manage']]);
  const id = await person();
  const made = await callRoute(routes, 'POST', `${base}/access`, { context, body: { subject: user(id), access: [cam(0, { roleId: R.guard })] } });
  assert.equal(made.statusCode, 200);
  assert.equal(made.body.data.grants[0].resource.id, w.cameras[0]);
  const bad = await callRoute(routes, 'POST', `${base}/access`, { context, body: { subject: user(id), access: [{ roleId: 'x' }] } });
  assert.deepEqual([bad.statusCode, bad.body.code], [400, 'VALIDATION']);
  assert.ok(bad.body.details.issues.length);
  const seen = await callRoute(routes, 'GET', `${base}/members/${id}/access`, { context });
  assert.equal(seen.body.data.member.id, id);
  const elsewhere = await makeOrg(t, 'give-other3');
  assert.equal((await callRoute(routes, 'GET', `/api/orgs/${elsewhere.org}/places`, { context })).statusCode, 404);
});
