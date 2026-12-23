// Invite and give access (migration 0034): an invitation that carries places, each with its own role and
// limits. Checked with the inviter's rights when it is made and again when it is accepted; given in the
// joining transaction, all of it or nothing; without a role, nothing across the org.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeOrg, actorFor, addMember, roleId } from './helpers/tenancy-fixture.js';
import { seedUser } from './helpers/db-seed.js';
import { openInvitationWorld, FAST_HASHER, PUBLIC_URL, tokenIn } from './helpers/invitation-world.js';
import { createInvitations } from '../src/identity/invitations.js';
import { createRolesService } from '../src/tenancy/roles.js';
import { createAudit } from '../src/audit/audit.js';
import { can } from '../src/policy/can.js';

let w; let t; let acme; let invites; let R;
const PASSWORD = 'correct horse battery staple';
const HOURS = { tz: 'Asia/Kolkata', windows: [{ days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00' }] };

before(async () => {
  w = await openInvitationWorld();
  t = w.t;
  acme = await makeOrg(t, 'acme-ia', { plan: 'enterprise' });
  R = Object.fromEntries(await Promise.all(['owner', 'admin', 'operator', 'viewer', 'guard', 'live_only', 'live_recordings', 'places_only']
    .map(async (k) => [k, await roleId(t.admin, k)])));
  invites = createInvitations({ db: t.db, sys: t.systemFor('src/identity/invitations.js'), outbox: w.outbox,
    sessions: w.sessions, throttle: w.throttle, hasher: FAST_HASHER, publicUrl: PUBLIC_URL, publicPerMinute: 1000, perDay: 1000,
    audit: createAudit({ db: t.db, sys: t.systemFor('src/audit/audit.js') }) });
});
after(() => t.close());

async function refused(fn) {
  try { await fn(); } catch (err) { return err; }
  assert.fail('expected a refusal');
}
const as = (userId, org = acme) => actorFor(t, org.org, userId, { now: Date.now() });
const camera = (i, extra) => ({ resource: { type: 'camera', id: acme.cameras[i] }, ...extra });
const accept = (made, extra = {}) => invites.accept({ token: tokenIn(made.link), displayName: 'New Person', password: PASSWORD, ip: '198.51.100.9', ...extra });
const userOf = async (email) => (await t.admin.query('select id from app.users where email = $1', [email])).rows[0]?.id;
const grantsOf = async (userId) => (await t.admin.query(
  'select * from app.grants where subject_user_id = $1 and revoked_at is null order by camera_id', [userId])).rows;
const auditOf = async (action) => (await t.admin.query('select * from app.audit_events where action = $1 order by at desc, id desc', [action])).rows;
const mayOn = async (userId, perm, i, now = Date.now()) => {
  const a = await actorFor(t, acme.org, userId, { now });
  return can(a.principal, perm, { type: 'camera', orgId: acme.org, cameraId: acme.cameras[i] }, a.ctx, a.snapshot).allow;
};

test('each camera its own access: on joining they get exactly that, and nothing across the org', async () => {
  const made = await invites.create(await as(acme.admin), { email: 'ravi@example.com',
    access: [camera(0, { roleId: R.live_only }), camera(1, { roleId: R.live_recordings, playbackMaxDays: 7 })] });
  assert.equal(made.role.id, R.places_only);
  assert.deepEqual(made.access.map((a) => [a.resource.id, a.role.name, a.here, a.playbackMaxDays]),
    [[acme.cameras[0], 'Live only', true, null], [acme.cameras[1], 'Live and recordings', true, 7]]);
  assert.equal((await invites.show({ token: tokenIn(made.link) })).placesOnly, true);
  assert.equal(await userOf('ravi@example.com'), undefined);

  assert.equal((await accept(made)).orgId, acme.org);

  const id = await userOf('ravi@example.com');
  assert.equal((await grantsOf(id)).length, 2);
  assert.equal(await mayOn(id, 'live.view', 0), true);
  assert.equal(await mayOn(id, 'playback.view', 0), false);
  assert.equal(await mayOn(id, 'live.view', 1), true);
  assert.equal(await mayOn(id, 'playback.view', 1), true);
  const a = await as(id);
  for (const perm of ['recorders.read', 'live.view', 'members.read']) {
    assert.equal(can(a.principal, perm, { type: 'org', orgId: acme.org }, a.ctx, a.snapshot).allow, false, perm);
  }
  const given = (await auditOf('grant.create')).filter((r) => r.details.invitationId === made.id);
  assert.equal(given.length, 2);
  assert.equal(given[0].actor_user_id, acme.admin);
});

test('limits are carried over: dates, weekly hours, networks, age of recordings', async () => {
  const validUntil = new Date(Date.now() + 30 * 86400e3).toISOString();
  const made = await invites.create(await as(acme.admin), { email: 'limits@example.com',
    access: [camera(0, { roleId: R.guard, validUntil, schedule: HOURS, ipAllow: ['203.0.113.0/24'], playbackMaxDays: 3, note: 'Nights' })] });
  await accept(made);
  const [g] = (await t.admin.query('select *, ip_allow::text[] as ips from app.grants where subject_user_id = $1', [await userOf('limits@example.com')])).rows;
  assert.equal(g.valid_until.toISOString(), validUntil);
  assert.deepEqual(g.schedule, HOURS);
  assert.deepEqual(g.ips, ['203.0.113.0/24']);
  assert.deepEqual([g.playback_max_days, g.note], [3, 'Nights']);
});

test('a list of actions becomes the role with exactly those, or a new custom role made with the invitation', async () => {
  const exact = await invites.create(await as(acme.admin), { email: 'exact@example.com',
    access: [camera(0, { permissions: ['live.view', 'live.audio', 'recorders.read'] })] });
  assert.equal(exact.access[0].role.id, R.live_only);
  const custom = { permissions: ['recorders.read', 'live.view', 'ptz.control'] };
  const made = await invites.create(await as(acme.admin), { email: 'custom@example.com', access: [camera(0, custom), camera(1, custom)] });
  assert.equal(made.access[0].role.name, 'Live, move camera');
  assert.equal(made.access[1].role.id, made.access[0].role.id, 'one role for both');
  const again = await invites.create(await as(acme.admin), { email: 'custom2@example.com', access: [camera(0, custom)] });
  assert.equal(again.access[0].role.id, made.access[0].role.id, 'reused');
  const roles = createRolesService({ db: t.db });
  const err = await refused(async () => roles.remove(await as(acme.owner), made.access[0].role.id));
  assert.equal(err.code, 'ROLE_IN_USE');
  assert.equal(err.details.invitations, 2);
});

test('making it is refused above the inviter\'s own rights, or without grants.manage; nothing is left behind', async () => {
  const count = async () => (await t.admin.query('select (select count(*) from app.invitations)::int as i, (select count(*) from app.roles)::int as r')).rows[0];
  const before = await count();
  const esc = await refused(async () => invites.create(await as(acme.admin), { email: 'e1@example.com',
    access: [camera(0, { permissions: ['live.view', 'bookmarks.read'] }), camera(1, { roleId: R.owner })] }));
  assert.equal(esc.code, 'ESCALATION');
  const denied = await refused(async () => invites.create(await as(acme.operator), { email: 'e2@example.com', access: [camera(0, { roleId: R.live_only })] }));
  assert.equal(denied.code, 'PERMISSION_DENIED');
  // members.manage alone does not give places.
  const roles = createRolesService({ db: t.db });
  const inviterRole = await roles.create(await as(acme.owner), { name: 'Inviter', permissions: ['members.manage', 'members.read', 'live.view', 'live.audio', 'recorders.read'] });
  const inviter = await addMember(t.admin, acme.org, 'inviter@acme-ia.test', 'viewer');
  await t.admin.query('update app.memberships set role_id = $3 where org_id = $1 and user_id = $2', [acme.org, inviter, inviterRole.id]);
  assert.equal((await refused(async () => invites.create(await as(inviter), { email: 'e3@example.com', access: [camera(0, { roleId: R.live_only })] }))).code, 'PERMISSION_DENIED');
  assert.deepEqual(await count(), { i: before.i, r: before.r + 1 });
});

test('bad input is VALIDATION; another org\'s camera is NOT_FOUND', async () => {
  const admin = await as(acme.admin);
  const bad = (body) => refused(() => invites.create(admin, { email: 'bad@example.com', ...body }));
  assert.equal((await bad({ access: [] })).code, 'VALIDATION');
  assert.equal((await bad({})).code, 'VALIDATION');
  assert.equal((await bad({ access: [camera(0, {})] })).code, 'VALIDATION');
  assert.equal((await bad({ access: [camera(0, { permissions: [] })] })).code, 'VALIDATION');
  assert.equal((await bad({ access: [camera(0, { permissions: ['platform.staff.manage'] })] })).code, 'VALIDATION');
  assert.equal((await bad({ access: [camera(0, { roleId: R.viewer }), camera(0, { roleId: R.guard })] })).code, 'VALIDATION');
  assert.equal((await bad({ access: [camera(0, { roleId: R.viewer, extra: 1 })] })).code, 'VALIDATION');
  const other = await makeOrg(t, 'other-ia');
  assert.equal((await bad({ access: [{ resource: { type: 'camera', id: other.cameras[0] }, roleId: R.viewer }] })).code, 'NOT_FOUND');
});

test('accepting is refused once the inviter lost the rights: no account, no membership, link still live', async () => {
  const boss = await addMember(t.admin, acme.org, 'boss@acme-ia.test', 'admin');
  const made = await invites.create(await as(boss), { email: 'late@example.com', access: [camera(0, { roleId: R.guard })] });
  const setRole = (id) => t.admin.query('update app.memberships set role_id = $3 where org_id = $1 and user_id = $2', [acme.org, boss, id]);
  await setRole(R.operator);
  const err = await refused(() => accept(made));
  assert.equal(err.code, 'ACCESS_CHANGED');
  assert.equal(err.status, 409);
  assert.equal(err.details, undefined, 'the reason is not told to the person accepting');
  assert.equal(await userOf('late@example.com'), undefined);
  const [row] = await auditOf('invitation.accept');
  assert.deepEqual([row.outcome, row.resource_id, row.details.reason], ['denied', made.id, 'PERMISSION_DENIED']);
  await setRole(R.admin);
  await accept(made);
  assert.equal((await grantsOf(await userOf('late@example.com'))).length, 1);
});

test('the role "Everything" is checked again on accepting too, when made with this feature', async () => {
  const boss = await addMember(t.admin, acme.org, 'boss2@acme-ia.test', 'admin');
  const made = await invites.create(await as(boss), { email: 'every@example.com', roleId: R.viewer, access: [] });
  assert.equal(made.role.name, 'Viewer');
  await t.admin.query('delete from app.memberships where org_id = $1 and user_id = $2', [acme.org, boss]);
  assert.equal((await refused(() => accept(made))).code, 'ACCESS_CHANGED');
});

test('a camera that is gone: accepting gives nothing at all; the list says so; it can be cancelled, not resent', async () => {
  const org = await makeOrg(t, 'gone-ia');
  const place = (i) => ({ resource: { type: 'camera', id: org.cameras[i] }, roleId: R.live_only });
  const made = await invites.create(await as(org.admin, org), { email: 'gone@example.com', access: [place(0), place(1)] });
  await t.admin.query('delete from app.cameras where id = $1', [org.cameras[1]]);
  assert.equal((await refused(() => accept(made))).code, 'ACCESS_CHANGED');
  assert.equal(await userOf('gone@example.com'), undefined);
  const [listed] = await invites.list(await as(org.admin, org));
  assert.deepEqual(listed.access.map((a) => a.here), [true, false]);
  assert.equal((await refused(async () => invites.resend(await as(org.admin, org), made.id))).code, 'ACCESS_CHANGED');
  await invites.revoke(await as(org.admin, org), made.id);
  assert.equal((await refused(() => accept(made))).code, 'TOKEN_INVALID');
});

test('withdrawn and expired invitations give nothing', async () => {
  const made = await invites.create(await as(acme.admin), { email: 'withdrawn@example.com', access: [camera(0, { roleId: R.guard })] });
  await invites.revoke(await as(acme.admin), made.id);
  assert.equal((await refused(() => accept(made))).code, 'TOKEN_INVALID');
  const old = await invites.create(await as(acme.admin), { email: 'old@example.com', access: [camera(0, { roleId: R.guard })] });
  await t.admin.query("update app.invitations set expires_at = now() - interval '1 minute' where id = $1", [old.id]);
  assert.equal((await refused(() => accept(old))).code, 'TOKEN_INVALID');
  assert.equal(await userOf('old@example.com'), undefined);
});

test('someone who already has an account accepts signed in and gets the places', async () => {
  const id = await seedUser(t.admin, 'known@example.com');
  const made = await invites.create(await as(acme.admin), { email: 'known@example.com', access: [camera(1, { roleId: R.guard })] });
  assert.equal((await refused(() => accept(made))).code, 'ACCOUNT_EXISTS');
  await invites.accept({ token: tokenIn(made.link), principal: { kind: 'user', userId: id }, ip: '198.51.100.9' });
  assert.deepEqual((await grantsOf(id)).map((g) => g.camera_id), [acme.cameras[1]]);
});

test('sent again by another admin: from then on that admin\'s rights count', async () => {
  const boss = await addMember(t.admin, acme.org, 'boss3@acme-ia.test', 'admin');
  const made = await invites.create(await as(boss), { email: 'again@example.com', access: [camera(0, { roleId: R.guard })] });
  await t.admin.query('delete from app.memberships where org_id = $1 and user_id = $2', [acme.org, boss]);
  const again = await invites.resend(await as(acme.admin), made.id);
  await accept(again);
  const [g] = await grantsOf(await userOf('again@example.com'));
  assert.equal(g.created_by, acme.admin);
});

test('an org that lets people in from its own networks only: accepting still gives the places', async () => {
  const org = await makeOrg(t, 'net-ia');
  const made = await invites.create(await as(org.admin, org), { email: 'net@example.com', access: [{ resource: { type: 'site', id: org.site }, roleId: R.viewer }] });
  await t.admin.query(`update app.orgs set security = security || '{"ipAllowlist":["203.0.113.0/24"]}'::jsonb where id = $1`, [org.org]);
  await accept(made);
  assert.equal((await grantsOf(await userOf('net@example.com'))).length, 1);
});

test('someone here only through support access is told an Owner or Admin must send it', async () => {
  const actor = await as(acme.admin);
  const staff = await seedUser(t.admin, 'staff@platform.test');
  const entered = { ...actor, snapshot: { ...actor.snapshot, membership: null }, principal: { ...actor.principal, userId: staff, amr: ['pwd', 'totp'],
    support: { id: 's1', orgId: acme.org, mode: 'enter', via: 'integrator', staffUserId: staff, writeAllowed: true, expiresAt: Date.now() + 60_000,
      parentOrgId: 'p1', parentPerms: new Set([...actor.snapshot.membership.perms, 'customers.manage']) } } };
  const inCustomer = { ...entered, snapshot: { ...entered.snapshot, org: { ...entered.snapshot.org, parentOrgId: 'p1' } } };
  const err = await refused(() => invites.create(inCustomer, { email: 'sup@example.com', access: [camera(0, { roleId: R.live_only })] }));
  assert.equal(err.code, 'PERMISSION_DENIED');
  assert.match(err.message, /support access/);
});

test('the old request keeps its answer and its row: a role, and no access at all', async () => {
  const made = await invites.create(await as(acme.admin), { email: 'plain@example.com', roleId: R.viewer });
  assert.equal('access' in made, false);
  const { rows: [row] } = await t.admin.query('select access, role_id from app.invitations where id = $1', [made.id]);
  assert.deepEqual([row.access, row.role_id], [null, R.viewer]);
  await accept(made);
  assert.equal((await grantsOf(await userOf('plain@example.com'))).length, 0);
});
