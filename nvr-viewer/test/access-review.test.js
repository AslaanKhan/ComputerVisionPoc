// The review of "Invite and give access": ids in capitals, limits the plan has locked, a page that is out of
// date, who sees a share's networks and note, a disabled inviter, and the size of the largest request.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { actorFor, addMember, makeOrg, roleId } from './helpers/tenancy-fixture.js';
import { openInvitationWorld, FAST_HASHER, PUBLIC_URL, tokenIn } from './helpers/invitation-world.js';
import { callRoute } from './helpers/route-call.js';
import { createInvitations } from '../src/identity/invitations.js';
import { ORG_PERMISSION_KEYS } from '../src/policy/permissions.js';
import { can } from '../src/policy/can.js';
import { MAX_PLACES } from '../src/tenancy/access-shape.js';
import { createAccessService } from '../src/tenancy/access.js';
import { createEffectiveAccess } from '../src/tenancy/effective-access.js';
import { createGrantsService } from '../src/tenancy/grants.js';
import { createGroupsService } from '../src/tenancy/groups.js';
import { createMembersService } from '../src/tenancy/members.js';
import { createRolesService } from '../src/tenancy/roles.js';
import { accessRoutes } from '../src/web/access-routes.js';
import { grantRoutes } from '../src/web/grant-routes.js';
import { ACCESS_BODY } from '../src/web/http-utils.js';
import { invitationRoutes } from '../src/web/invitation-routes.js';

let w; let t; let acme; let R; let invites; let access; let grants; let members; let roles; let effective;
let n = 0;
const HOURS = { tz: 'Asia/Kolkata', windows: [{ days: [1, 2, 3], from: '09:00', to: '18:00' }] };
const NETS = ['203.0.113.0/24', '198.51.100.7/32'];

before(async () => {
  w = await openInvitationWorld();
  t = w.t;
  acme = await makeOrg(t, 'acme-rev', { plan: 'enterprise' });
  R = Object.fromEntries(await Promise.all(['owner', 'admin', 'viewer', 'guard', 'live_only', 'places_only']
    .map(async (k) => [k, await roleId(t.admin, k)])));
  invites = createInvitations({ db: t.db, sys: t.systemFor('src/identity/invitations.js'), outbox: w.outbox, sessions: w.sessions,
    throttle: w.throttle, hasher: FAST_HASHER, publicUrl: PUBLIC_URL, publicPerMinute: 1000, perDay: 1000 });
  [access, grants, members, roles, effective] = [createAccessService, createGrantsService, createMembersService, createRolesService, createEffectiveAccess]
    .map((make) => make({ db: t.db }));
});
after(() => t.close());

const refused = async (fn) => { try { await fn(); } catch (err) { return err; } return assert.fail('expected a refusal'); };
const as = (id) => actorFor(t, acme.org, id, { now: Date.now() });
const cam = (i, extra) => ({ resource: { type: 'camera', id: acme.cameras[i] }, ...extra });
const user = (id) => ({ type: 'user', id });
const person = (role = 'viewer') => addMember(t.admin, acme.org, `r${n += 1}@rev.test`, role);
const active = async (id) => (await t.admin.query('select * from app.grants where subject_user_id = $1 and revoked_at is null order by id', [id])).rows;
/** The actor on a plan without weekly hours and network limits. */
const downgraded = (actor) => ({ ...actor, snapshot: { ...actor.snapshot, entitlements: new Map([...actor.snapshot.entitlements,
  ...['sharing.schedules', 'sharing.ipAllowlist'].map((k) => [k, { enabled: false, source: 'plan' }])]) } });
const accept = (made) => invites.accept({ token: tokenIn(made.link), displayName: 'New', password: 'correct horse battery staple', ip: '198.51.100.9' });

test('ids in capitals: nobody gives themselves access, by either route, so none is left after a demotion', async () => {
  const boss = await person('admin');
  const all = { resource: { type: 'org', id: acme.org.toUpperCase() }, roleId: R.admin };
  const post = async (routes, path, body) => {
    const actor = await as(boss);
    return callRoute(routes, 'POST', `/api/orgs/${acme.org}${path}`, { body, context: { principal: actor.principal, snap: actor.snapshot, policyCtx: actor.ctx } });
  };
  for (const id of [boss, boss.toUpperCase()]) {
    const given = await post(accessRoutes({ access, effective }), '/access', { subject: user(id), access: [all] });
    assert.deepEqual([given.statusCode, given.body.code], [400, 'VALIDATION']);
    const made = await post(grantRoutes({ grants }), '/grants', { subject: user(id), ...all });
    assert.deepEqual([made.statusCode, made.body.code], [400, 'VALIDATION']);
  }
  await members.patch(await as(acme.owner), boss.toUpperCase(), { roleId: R.viewer });
  const demoted = await as(boss);
  assert.equal(can(demoted.principal, 'members.manage', { type: 'org', orgId: acme.org }, demoted.ctx, demoted.snapshot).allow, false);
  assert.deepEqual(await active(boss), []);
});

test('ids in capitals: groups keep their members, leaving works, a place listed twice is seen', async () => {
  const groups = createGroupsService({ db: t.db });
  const owner = await as(acme.owner);
  const id = await person();
  const group = await groups.create(owner, { name: 'Capitals' });
  await groups.setMembers(owner, group.id, { userIds: [id] });
  const again = await groups.setMembers(owner, group.id.toUpperCase(), { userIds: [id.toUpperCase(), id] });
  assert.deepEqual(again, { id: group.id, userIds: [id] });
  assert.equal((await t.admin.query('select 1 from app.group_members where group_id = $1', [group.id])).rows.length, 1);
  const twice = await refused(() => access.give(owner, { subject: user(id), access: [cam(0, { roleId: R.guard }),
    { resource: { type: 'camera', id: acme.cameras[0].toUpperCase() }, roleId: R.guard }] }));
  assert.equal(twice.code, 'VALIDATION');
  await members.remove(await as(id), id.toUpperCase());
});

test('a role a pending invitation uses is not deleted, however its id was typed', async () => {
  const owner = await as(acme.owner);
  const role = await roles.create(owner, { name: 'Night desk', permissions: ['live.view', 'recorders.read'] });
  const made = await invites.create(owner, { email: 'caps@example.com', access: [cam(0, { roleId: role.id.toUpperCase() })] });
  assert.equal(made.access[0].role.name, 'Night desk');
  for (const id of [role.id, role.id.toUpperCase()]) assert.equal((await refused(() => roles.remove(owner, id))).code, 'ROLE_IN_USE');
  await accept(made);
});

test('limits the plan has locked: kept when only the role changes; never dropped or changed', async () => {
  const owner = await as(acme.owner);
  const lesser = downgraded(owner);
  const id = await person();
  await access.give(owner, { subject: user(id), access: [cam(0, { roleId: R.guard, schedule: HOURS, ipAllow: NETS })] });
  const [old] = await grants.list(owner, { subject: user(id) });
  const replace = (extra) => access.give(lesser, { subject: user(id), revoke: [old.id], access: [cam(0, { roleId: R.live_only, ...extra })] });
  const wider = { ...HOURS, windows: [{ days: [1, 2, 3, 4], from: '09:00', to: '18:00' }] };
  for (const extra of [{}, { schedule: old.schedule }, { schedule: null, ipAllow: null }, { schedule: wider, ipAllow: old.ipAllow },
    { schedule: old.schedule, ipAllow: ['0.0.0.0/0'] }]) {
    const err = await refused(() => replace(extra));
    assert.equal(err.status, 403, JSON.stringify(extra));
    assert.match(err.message, /Your plan no longer lets you change/);
  }
  assert.deepEqual((await active(id)).map((g) => g.id), [old.id]);
  const out = await replace({ schedule: old.schedule, ipAllow: [...old.ipAllow].reverse() });
  assert.equal(out.grants[0].role.name, 'Live only');
  assert.deepEqual(out.grants[0].schedule, HOURS);
  assert.deepEqual([...out.grants[0].ipAllow].sort(), [...NETS].sort());
  // Those limits on another place are new ones there, and need the plan.
  assert.equal((await refused(() => access.give(lesser, { subject: user(id), access: [cam(1, { roleId: R.live_only, schedule: HOURS })] }))).status, 403);
  await access.give(lesser, { subject: user(id), revoke: [out.grants[0].id] });
  assert.deepEqual(await active(id), [], 'taking it away is always possible');
});

test('a page that is out of date: what it saw must still be so; without it, as before', async () => {
  const owner = await as(acme.owner);
  const id = await person();
  const give = (seen, i) => access.give(owner, { subject: user(id), access: [cam(i, { roleId: R.guard })], ...(seen ? { seen } : {}) });
  const first = await give({ roleId: R.viewer, grantIds: [] }, 0);
  assert.equal((await refused(() => give({ roleId: R.viewer, grantIds: [] }, 0))).code, 'STALE', 'a second page would add a second share');
  assert.equal((await refused(() => give({ roleId: R.guard, grantIds: [first.grants[0].id] }, 1))).code, 'STALE');
  assert.equal((await active(id)).length, 1);
  await give({ roleId: R.viewer, grantIds: [first.grants[0].id.toUpperCase()] }, 1);
  await give(null, 0);
  assert.equal((await active(id)).length, 3);
  await access.give(owner, { subject: user(id), revoke: (await active(id)).map((g) => g.id), seen: { grantIds: (await active(id)).map((g) => g.id) } });
  const group = await createGroupsService({ db: t.db }).create(owner, { name: 'Seen' });
  const toGroup = (seen) => access.give(owner, { subject: { type: 'group', id: group.id }, access: [cam(0, { roleId: R.guard })], seen });
  await toGroup({ grantIds: [] });
  assert.equal((await refused(() => toGroup({ grantIds: [] }))).code, 'STALE');
});

test('networks and notes are for those who manage shares; others are told only that there is a network limit', async () => {
  const owner = await as(acme.owner);
  const role = await roles.create(owner, { name: 'People desk', permissions: ['members.manage', 'members.read'] });
  const desk = await person();
  await t.admin.query('update app.memberships set role_id = $2 where user_id = $1', [desk, role.id]);
  const id = await person();
  const place = cam(1, { roleId: R.guard, ipAllow: NETS, note: 'secret note' });
  await access.give(owner, { subject: user(id), access: [place] });
  await invites.create(owner, { email: 'hidden@example.com', access: [place] });
  const read = async (actor) => JSON.stringify([await effective.show(actor, id), await invites.list(actor)]);
  const [full, less] = [await read(owner), await read(await as(desk))];
  assert.match(full, /203\.0\.113\.0/);
  assert.match(full, /secret note/);
  assert.doesNotMatch(less, /203\.0\.113\.0|198\.51\.100\.7|secret note/);
  assert.equal(less.match(/"ipRestricted":true/g).length, 2);
});

test('an inviter whose account is turned off gives nothing any more', async () => {
  const boss = await person('admin');
  const made = await invites.create(await as(boss), { email: 'off@example.com', access: [cam(0, { roleId: R.guard })] });
  await t.admin.query("update app.users set status = 'disabled' where id = $1", [boss]);
  assert.equal((await refused(() => accept(made))).code, 'ACCESS_CHANGED');
  assert.equal((await t.admin.query("select 1 from app.users where email = 'off@example.com'")).rows.length, 0);
  await t.admin.query("update app.users set status = 'active' where id = $1", [boss]);
  await accept(made);
});

test(`${MAX_PLACES} places with every limit fit in one request, on these two routes only`, async () => {
  const windows = Array.from({ length: 28 }, (_, i) => ({ days: [1, 2, 3, 4, 5, 6, 7], from: '09:00', to: `1${i % 10}:30` }));
  const place = { resource: { type: 'recorder', id: acme.recorder }, permissions: ORG_PERMISSION_KEYS, validFrom: '2026-12-01T00:00:00.000Z',
    validUntil: '2027-12-01T00:00:00.000Z', schedule: { tz: 'America/Argentina/Buenos_Aires', windows },
    ipAllow: Array.from({ length: 32 }, (_, i) => `2001:0db8:85a3:0000:0000:8a2e:0370:${(0x7000 + i).toString(16)}/128`), playbackMaxDays: 3650, note: 'र'.repeat(300) };
  const body = { subject: user(acme.viewer), email: 'big@example.com', access: Array.from({ length: MAX_PLACES }, () => place) };
  const size = Buffer.byteLength(JSON.stringify(body));
  assert.ok(size > 64 * 1024 && size <= ACCESS_BODY.maxBytes, `${size} bytes`);
  const got = [];
  const keep = { give: async (a, b) => { got.push(b.access.length); return {}; }, create: async (a, b) => { got.push(b.access.length); return {}; } };
  const actor = await as(acme.owner);
  const send = (routes, path) => callRoute(routes, 'POST', `/api/orgs/${acme.org}${path}`, { body, context: { principal: actor.principal, snap: actor.snapshot, policyCtx: actor.ctx } });
  await send(accessRoutes({ access: keep, effective }), '/access');
  await send(invitationRoutes({ invitations: keep, cookies: {} }), '/invitations');
  assert.deepEqual(got, [MAX_PLACES, MAX_PLACES]);
  await assert.rejects(send(grantRoutes({ grants }), '/grants'), /too large/);
});
