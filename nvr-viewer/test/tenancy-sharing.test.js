// Sites, groups and grants (T6.1-T6.3 services, spec §12.2-§12.3, §7.3, §8.2): input checked with zod,
// a feature per field, no escalation at the resource, a recorder moved only with recorders.manage on both
// sites.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTenancyDb, makeOrg, actorFor, roleId, addMember, NOW } from './helpers/tenancy-fixture.js';
import { seedSite, seedUser, policyVersion } from './helpers/db-seed.js';
import { createSitesService } from '../src/tenancy/sites.js';
import { createGroupsService } from '../src/tenancy/groups.js';
import { createGrantsService } from '../src/tenancy/grants.js';

let t; let w; let ent; let entries;
let sites; let groups; let grants;

before(async () => {
  t = await openTenancyDb();
  w = await makeOrg(t, 'share-biz');
  ent = await makeOrg(t, 'share-ent', { plan: 'enterprise' });
  entries = [];
  const deps = { db: t.db, audit: { write: (e) => { entries.push(e); } } };
  sites = createSitesService(deps);
  groups = createGroupsService(deps);
  grants = createGrantsService(deps);
});
after(() => t.close());

const as = (org, userId, options) => actorFor(t, org, userId, options);

async function refused(fn) {
  try { await fn(); } catch (err) { return err; }
  assert.fail('expected a refusal');
}

/** A user holding a built-in role only through a grant on one site. */
async function siteInstaller(org, siteId, email) {
  const userId = await addMember(t.admin, org, email, 'viewer');
  await t.admin.query(`insert into app.grants (org_id, subject_type, subject_user_id, resource_type, site_id,
    role_id, created_by) values ($1, 'user', $2, 'site', $3, $4, $2)`, [org, userId, siteId,
    await roleId(t.admin, 'installer')]);
  return userId;
}

// ---- sites ----

test('sites: create, rename, list; time zones checked; names unique', async () => {
  const admin = await as(w.org, w.admin);
  const site = await sites.create(admin, { name: 'Warehouse', timezone: 'Europe/London', address: '1 Dock Rd' });
  assert.equal(site.timezone, 'Europe/London');
  assert.equal((await refused(() => sites.create(admin, { name: 'X', timezone: 'Mars/Base' }))).code, 'VALIDATION');
  assert.equal((await refused(() => sites.create(admin, { name: 'Warehouse', timezone: 'UTC' }))).code, 'NAME_TAKEN');
  const renamed = await sites.patch(admin, site.id, { name: 'Depot', address: null });
  assert.equal(renamed.name, 'Depot');
  assert.equal(renamed.address, null);
  const list = await sites.list(await as(w.org, w.viewer));
  assert.ok(list.some((s) => s.id === site.id && s.recorderCount === 0));
  assert.ok(list.some((s) => s.id === w.site && s.recorderCount === 1));
  assert.equal(entries.at(-1).action, 'site.update');
  const denied = await refused(async () => sites.create(await as(w.org, w.operator), { name: 'Op', timezone: 'UTC' }));
  assert.equal(denied.code, 'PERMISSION_DENIED');
});

test('sites: the list shows only the sites the caller may see', async () => {
  const other = await seedSite(t.admin, w.org, 'Hidden');
  const installer = await siteInstaller(w.org, w.site, 'site-only@share-biz.test');
  await t.admin.query("delete from app.memberships where org_id = $1 and user_id = $2", [w.org, installer]);
  const list = await sites.list(await as(w.org, installer));
  assert.deepEqual(list.map((s) => s.id), [w.site]);
  assert.ok(other);
});

test('sites: a site with recorders is not deleted; an empty one is', async () => {
  const admin = await as(w.org, w.admin);
  assert.equal((await refused(() => sites.remove(admin, w.site))).code, 'SITE_NOT_EMPTY');
  const empty = await sites.create(admin, { name: 'Empty', timezone: 'Asia/Kolkata' });
  await sites.remove(admin, empty.id);
  assert.equal((await refused(() => sites.remove(admin, empty.id))).code, 'NOT_FOUND');
  const plan = await makeOrg(t, 'share-pro', { plan: 'pro' });
  const gated = await refused(async () => sites.create(await as(plan.org, plan.owner), { name: 'B', timezone: 'UTC' }));
  assert.equal(gated.code, 'NOT_IN_PLAN');
});

test('moving a recorder needs recorders.manage on both sites, and bumps the policy version', async () => {
  const b = await seedSite(t.admin, w.org, 'Second');
  const installer = await siteInstaller(w.org, w.site, 'installer-a@share-biz.test');
  const refusedMove = await refused(async () => sites.moveRecorder(await as(w.org, installer), w.recorder, b));
  assert.equal(refusedMove.code, 'PERMISSION_DENIED');
  const before = await policyVersion(t.admin, w.org);
  const moved = await sites.moveRecorder(await as(w.org, w.admin), w.recorder, b);
  assert.equal(moved.siteId, b);
  assert.ok(await policyVersion(t.admin, w.org) > before);
  await sites.moveRecorder(await as(w.org, w.admin), w.recorder, w.site);
  const nowhere = await refused(async () => sites.moveRecorder(await as(w.org, w.admin), w.recorder, ent.site));
  assert.equal(nowhere.code, 'NOT_FOUND');
});

// ---- groups ----

test('groups: create, members (only members of the org), rename, delete', async () => {
  const admin = await as(w.org, w.admin);
  const group = await groups.create(admin, { name: 'Night shift', description: 'Guards' });
  const set = await groups.setMembers(admin, group.id, { userIds: [w.viewer, w.operator] });
  assert.deepEqual([...set.userIds].sort(), [w.operator, w.viewer].sort());
  const outsider = await refused(() => groups.setMembers(admin, group.id, { userIds: [ent.viewer] }));
  assert.equal(outsider.code, 'VALIDATION');
  const list = await groups.list(admin);
  assert.equal(list.find((g) => g.id === group.id).memberCount, 2);
  await groups.patch(admin, group.id, { name: 'Late shift' });
  assert.equal((await refused(() => groups.create(admin, { name: 'Late shift' }))).code, 'NAME_TAKEN');
  await groups.remove(admin, group.id);
  assert.equal((await refused(() => groups.remove(admin, group.id))).code, 'NOT_FOUND');
  const denied = await refused(async () => groups.list(await as(w.org, w.operator)));
  assert.equal(denied.code, 'PERMISSION_DENIED');
});

test('groups: adding someone to a group is giving them its grants, so the same no-escalation rule holds', async () => {
  const owner = await as(w.org, w.owner);
  const group = await groups.create(owner, { name: 'Owners by grant' });
  await grants.create(owner, { subject: { type: 'group', id: group.id }, resource: { type: 'org', id: w.org },
    roleId: await roleId(t.admin, 'owner') });
  const err = await refused(async () => groups.setMembers(await as(w.org, w.admin), group.id, { userIds: [w.viewer] }));
  assert.equal(err.code, 'ESCALATION');
});

// ---- grants ----

test('grants: within the caller\'s rights at that resource; a role beyond them is refused', async () => {
  const admin = await as(w.org, w.admin);
  const g = await grants.create(admin, { subject: { type: 'user', id: w.viewer },
    resource: { type: 'camera', id: w.cameras[0] }, roleId: await roleId(t.admin, 'guard'),
    validUntil: '2027-01-31T00:00:00Z', playbackMaxDays: 1, note: 'Cover for January' });
  assert.equal(g.resource.type, 'camera');
  assert.equal(g.playbackMaxDays, 1);
  assert.equal(entries.at(-1).action, 'grant.create');
  const up = await refused(async () => grants.create(admin, { subject: { type: 'user', id: w.viewer },
    resource: { type: 'org', id: w.org }, roleId: await roleId(t.admin, 'owner') }));
  assert.equal(up.code, 'ESCALATION');
  const installer = await siteInstaller(w.org, w.site, 'grant-installer@share-biz.test');
  const noManage = await refused(async () => grants.create(await as(w.org, installer), {
    subject: { type: 'user', id: w.viewer }, resource: { type: 'site', id: w.site },
    roleId: await roleId(t.admin, 'viewer') }));
  assert.equal(noManage.code, 'PERMISSION_DENIED');
});

test('grants: schedules need sharing.schedules and a real time zone; IP lists need sharing.ipAllowlist', async () => {
  const admin = await as(w.org, w.admin);
  const guard = await roleId(t.admin, 'guard');
  const base = { subject: { type: 'user', id: w.viewer }, resource: { type: 'site', id: w.site }, roleId: guard };
  const night = { tz: 'Asia/Kolkata', windows: [{ days: [1, 2, 3, 4, 5], from: '22:00', to: '06:00' }] };
  const ok = await grants.create(admin, { ...base, schedule: night });
  assert.deepEqual(ok.schedule, night);
  const badTz = await refused(() => grants.create(admin, { ...base, schedule: { ...night, tz: 'Nowhere/City' } }));
  assert.equal(badTz.code, 'VALIDATION');
  const badDay = await refused(() => grants.create(admin, { ...base,
    schedule: { tz: 'UTC', windows: [{ days: [0], from: '01:00', to: '02:00' }] } }));
  assert.equal(badDay.code, 'VALIDATION');
  const ip = await refused(() => grants.create(admin, { ...base, ipAllow: ['10.0.0.0/8'] }));
  assert.equal(ip.code, 'NOT_IN_PLAN');
  assert.equal(ip.details.feature, 'sharing.ipAllowlist');
  const entAdmin = await as(ent.org, ent.admin);
  const entBase = { subject: { type: 'user', id: ent.viewer }, resource: { type: 'org', id: ent.org },
    roleId: await roleId(t.admin, 'viewer') };
  assert.equal((await refused(() => grants.create(entAdmin, { ...entBase, ipAllow: [] }))).code, 'VALIDATION');
  const withIp = await grants.create(entAdmin, { ...entBase, ipAllow: ['10.0.0.0/8'] });
  assert.deepEqual(withIp.ipAllow, ['10.0.0.0/8']);
  const hostBits = await refused(() => grants.create(entAdmin, { ...entBase, ipAllow: ['10.0.0.1/8'] }));
  assert.equal(hostBits.code, 'VALIDATION');
  const window = await refused(() => grants.create(admin, { ...base, validFrom: '2027-02-01T00:00:00Z',
    validUntil: '2027-01-01T00:00:00Z' }));
  assert.equal(window.code, 'VALIDATION');
});

test('grants: outside the org needs grants.crossOrg; the subject org bumps too', async () => {
  const admin = await as(w.org, w.admin);
  const viewer = await roleId(t.admin, 'viewer');
  const stranger = await seedUser(t.admin, 'stranger@elsewhere.test');
  const toUser = await grants.create(admin, { subject: { type: 'user', id: stranger },
    resource: { type: 'recorder', id: w.recorder }, roleId: viewer });
  assert.equal(toUser.crossOrg, true);
  const before = await policyVersion(t.admin, ent.org);
  const toOrg = await grants.create(admin, { subject: { type: 'org', id: ent.org },
    resource: { type: 'recorder', id: w.recorder }, roleId: viewer });
  assert.equal(toOrg.crossOrg, true);
  assert.ok(await policyVersion(t.admin, ent.org) > before);
  const self = await refused(() => grants.create(admin, { subject: { type: 'org', id: w.org },
    resource: { type: 'recorder', id: w.recorder }, roleId: viewer }));
  assert.equal(self.code, 'VALIDATION');

  // Without the crossOrg right (an Operator-level custom role with grants.manage only).
  const custom = await t.admin.query(`insert into app.roles (org_id, name, scope) values ($1, 'Sharer', 'org')
    returning id`, [w.org]);
  await t.admin.query(`insert into app.role_permissions (role_id, org_id, permission)
    select $1, $2, unnest(array['grants.manage', 'recorders.read', 'live.view', 'live.audio'])`, [custom.rows[0].id, w.org]);
  const sharer = await addMember(t.admin, w.org, 'sharer@share-biz.test', 'viewer');
  await t.admin.query('update app.memberships set role_id = $1 where user_id = $2 and org_id = $3',
    [custom.rows[0].id, sharer, w.org]);
  const liveOnly = await roleId(t.admin, 'live_only');
  const err = await refused(async () => grants.create(await as(w.org, sharer), { subject: { type: 'user', id: stranger },
    resource: { type: 'recorder', id: w.recorder }, roleId: liveOnly }));
  assert.equal(err.code, 'PERMISSION_DENIED');
  const inside = await grants.create(await as(w.org, sharer), { subject: { type: 'user', id: w.viewer },
    resource: { type: 'recorder', id: w.recorder }, roleId: liveOnly });
  assert.equal(inside.crossOrg, false);
});

test('grants: list, patch (fields only, nulls clear), revoke', async () => {
  const admin = await as(w.org, w.admin);
  const g = await grants.create(admin, { subject: { type: 'user', id: w.operator },
    resource: { type: 'site', id: w.site }, roleId: await roleId(t.admin, 'viewer'), playbackMaxDays: 7, note: 'n' });
  const patched = await grants.patch(admin, g.id, { playbackMaxDays: null, note: 'changed',
    roleId: await roleId(t.admin, 'live_only') });
  assert.equal(patched.playbackMaxDays, null);
  assert.equal(patched.note, 'changed');
  const subjectChange = await refused(() => grants.patch(admin, g.id, { subject: { type: 'user', id: w.viewer } }));
  assert.equal(subjectChange.code, 'VALIDATION');
  const listed = await grants.list(admin, { resource: { type: 'site', id: w.site } });
  const row = listed.find((x) => x.id === g.id);
  assert.equal(row.subject.email, 'operator@share-biz.test');
  assert.equal(typeof row.subject.name, 'string');
  assert.equal(row.resource.name, 'Main');
  await grants.revoke(admin, g.id);
  const after = await grants.list(admin, { resource: { type: 'site', id: w.site } });
  assert.equal(after.some((x) => x.id === g.id), false);
  const { rows } = await t.admin.query('select revoked_at, revoked_by from app.grants where id = $1', [g.id]);
  assert.ok(rows[0].revoked_at);
  assert.equal(rows[0].revoked_by, w.admin);
  assert.equal((await refused(() => grants.patch(admin, g.id, { note: 'x' }))).code, 'NOT_FOUND');
});

test('grants: an Admin cannot change or revoke-and-replace a grant above their own rights', async () => {
  const owner = await as(w.org, w.owner);
  const big = await grants.create(owner, { subject: { type: 'user', id: w.viewer },
    resource: { type: 'org', id: w.org }, roleId: await roleId(t.admin, 'owner') });
  const err = await refused(async () => grants.patch(await as(w.org, w.admin), big.id, { note: 'mine now' }));
  assert.equal(err.code, 'ESCALATION');
});

test('grants after a plan downgrade: clearing a restriction needs its feature, so editing a note keeps it', async () => {
  const org = await makeOrg(t, 'share-down', { plan: 'enterprise' });
  const schedule = { tz: 'Asia/Kolkata', windows: [{ days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00' }] };
  const g = await grants.create(await as(org.org, org.admin), { subject: { type: 'user', id: org.viewer },
    resource: { type: 'site', id: org.site }, roleId: await roleId(t.admin, 'viewer'), schedule, ipAllow: ['10.0.0.0/8'] });
  await t.admin.query("update app.orgs set plan_key = 'pro' where id = $1", [org.org]);
  const down = await as(org.org, org.admin);
  // What the UI sends once the plan lacks the features: the restrictions as null, with the note.
  const kept = await grants.patch(down, g.id, { note: 'renamed', schedule: null, ipAllow: null });
  assert.equal(kept.note, 'renamed');
  assert.deepEqual(kept.schedule, schedule, 'the schedule stays');
  assert.deepEqual(kept.ipAllow, ['10.0.0.0/8'], 'the IP list stays');
  const { rows } = await t.admin.query('select schedule, ip_allow::text[] as ip from app.grants where id = $1', [g.id]);
  assert.ok(rows[0].schedule && rows[0].ip.length === 1);
  // A new restriction still needs its feature.
  assert.equal((await refused(() => grants.patch(down, g.id, { ipAllow: ['192.168.0.0/16'] }))).code, 'NOT_IN_PLAN');
  // With the features back, null clears.
  await t.admin.query("update app.orgs set plan_key = 'enterprise' where id = $1", [org.org]);
  const cleared = await grants.patch(await as(org.org, org.admin), g.id, { schedule: null, ipAllow: null });
  assert.equal(cleared.schedule, null);
  assert.equal(cleared.ipAllow, null);
});

test('grants: an expired grant can be edited, e.g. to extend it', async () => {
  const admin = await as(w.org, w.admin);
  const { rows } = await t.admin.query(`insert into app.grants (org_id, subject_type, subject_user_id, resource_type, site_id,
    role_id, valid_from, valid_until, created_by) values ($1, 'user', $2, 'site', $3, $4, $5, $6, $7) returning id`,
  [w.org, w.operator, w.site, await roleId(t.admin, 'viewer'), new Date(NOW - 20 * 86400e3), new Date(NOW - 86400e3), w.admin]);
  const until = new Date(NOW + 7 * 86400e3).toISOString();
  const extended = await grants.patch(admin, rows[0].id, { validUntil: until });
  assert.equal(Date.parse(extended.validUntil), Date.parse(until));
  const listed = await grants.list(admin, { subject: { type: 'user', id: w.operator } });
  assert.ok(listed.some((x) => x.id === rows[0].id));
});

test('shared with me: live grants of other orgs to me or my org, by org and recorder; never my own org', async () => {
  const { createSharedWithMe } = await import('../src/tenancy/shared.js');
  const shared = createSharedWithMe({ db: t.db });
  const host = await makeOrg(t, 'share-host');
  const mine = await makeOrg(t, 'share-mine');
  const viewerRole = await roleId(t.admin, 'viewer');
  const give = (cols, vals) => t.admin.query(`insert into app.grants (org_id, subject_type, ${cols}, role_id, created_by)
    values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [host.org, ...vals, viewerRole, host.owner]);
  const me = await as(mine.org, mine.viewer);
  assert.deepEqual(await shared.list(me), []);
  // To me, one camera; to my whole org, the recorder; an expired one and a revoked one are left out.
  await give('subject_user_id, resource_type, camera_id, valid_from, valid_until', ['user', mine.viewer, 'camera', host.cameras[1], null, null]);
  await give('subject_org_id, resource_type, recorder_id, valid_from, valid_until', ['org', mine.org, 'recorder', host.recorder, null, null]);
  await give('subject_user_id, resource_type, site_id, valid_from, valid_until', ['user', mine.viewer, 'site', host.site,
    '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z']);
  const out = await shared.list(me);
  assert.equal(out.length, 1);
  assert.equal(out[0].org.id, host.org);
  assert.deepEqual(out[0].recorders.map((r) => r.cameras), [[1, 2]]);
  // Someone of the host org sees nothing of its own; API keys, guests and support sessions see nothing.
  assert.deepEqual(await shared.list(await as(host.org, host.viewer)), []);
  assert.deepEqual(await shared.list({ principal: { kind: 'apiKey', keyId: 'k' } }), []);
  assert.deepEqual(await shared.list({ principal: { ...me.principal, support: { id: 's' } } }), []);
});
