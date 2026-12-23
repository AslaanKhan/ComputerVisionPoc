// An account that belongs to nothing any more is closed (src/identity/close-account.js), and an invitation opens
// it again; one that still belongs somewhere only loses the org it was removed from.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeOrg, actorFor, roleId, addMember } from './helpers/tenancy-fixture.js';
import { openInvitationWorld, FAST_HASHER, PUBLIC_URL, tokenIn } from './helpers/invitation-world.js';
import { createInvitations } from '../src/identity/invitations.js';
import { createAccountCloser, QUIET_MS } from '../src/identity/close-account.js';
import { createMembersService } from '../src/tenancy/members.js';
import { createSignIn } from '../src/identity/sign-in.js';
import { createAudit } from '../src/audit/audit.js';

const PASSWORD = 'correct horse battery staple';
const NEXT_PASSWORD = 'another long and quiet sentence';
let w; let t; let acme; let other; let invites; let members; let closer; let signIn;

before(async () => {
  w = await openInvitationWorld();
  t = w.t;
  acme = await makeOrg(t, 'acme');
  other = await makeOrg(t, 'other');
  const audit = createAudit({ db: t.db, sys: t.systemFor('src/audit/audit.js') });
  closer = createAccountCloser({ sys: t.systemFor('src/identity/close-account.js'), sessions: w.sessions, audit });
  members = createMembersService({ db: t.db, audit, afterRemoval: closer.afterRemoval });
  invites = createInvitations({ db: t.db, sys: t.systemFor('src/identity/invitations.js'), outbox: w.outbox, sessions: w.sessions,
    throttle: w.throttle, hasher: FAST_HASHER, publicUrl: PUBLIC_URL, audit });
  signIn = createSignIn({ sys: t.systemFor('src/identity/sign-in.js'), sessions: w.sessions, throttle: w.throttle,
    hasher: { ...FAST_HASHER, needsRehash: () => false } });
});
after(() => t.close());

const adminOf = (org) => actorFor(t, org.org, org.admin, { now: Date.now() });
const one = async (sql, params) => (await t.admin.query(sql, params)).rows[0];
const statusOf = async (id) => (await one('select status from app.users where id = $1', [id])).status;
const invite = async (org, email) => tokenIn((await invites.create(await adminOf(org), { email, roleId: await roleId(t.admin, 'viewer') })).link);
const join = async (org, email, password = PASSWORD, displayName = 'Someone') => {
  const done = await invites.accept({ token: await invite(org, email), displayName, password });
  return done.made;
};
const remove = async (org, userId) => members.remove(await adminOf(org), userId);
const grantTo = async (org, userId) => (await one(`insert into app.grants (org_id, subject_type, subject_user_id, role_id, created_by, resource_type)
  values ($1, 'user', $2, $3, $4, 'org') returning id`, [org.org, userId, await roleId(t.admin, 'viewer'), org.owner])).id;

test('removed from their only org: closed, signed out, credentials gone, and the audit log says so', async () => {
  const { session, token } = await join(acme, 'only@example.com');
  await remove(acme, session.userId);
  assert.equal(await statusOf(session.userId), 'deleted');
  assert.equal(await w.sessions.lookup(token), null);
  assert.equal(await one('select 1 as x from app.password_credentials where user_id = $1', [session.userId]), undefined);
  assert.equal((await signIn.signIn({ email: 'only@example.com', password: PASSWORD })).status, 'invalid');
  assert.ok(await one("select 1 as x from app.audit_events where action = 'account.close' and resource_id = $1", [session.userId]));
});

test('invited again, by any org: a new password opens the same account, and it signs in with it', async () => {
  const { session } = await join(acme, 'back@example.com', PASSWORD, 'Old Name');
  await remove(acme, session.userId);
  const token = await invite(other, 'Back@Example.com');
  assert.equal((await invites.show({ token })).accountExists, false, 'the page offers a new account, not a sign-in');
  const done = await invites.accept({ token, displayName: 'New Name', password: NEXT_PASSWORD });
  assert.equal(done.made.session.userId, session.userId);
  assert.equal(done.made.session.activeOrgId, other.org);
  assert.equal((await one('select count(*)::int as n from app.login_throttle where subject like $1', [`%${session.userId}%`])).n, 0, 'no lock left from the old password');
  assert.deepEqual({ ...await one('select status, display_name from app.users where id = $1', [session.userId]) }, { status: 'active', display_name: 'New Name' });
  assert.equal((await signIn.signIn({ email: 'back@example.com', password: PASSWORD })).status, 'invalid');
  assert.equal((await signIn.signIn({ email: 'back@example.com', password: NEXT_PASSWORD })).status, 'done');
  const { rows } = await t.admin.query('select org_id from app.memberships where user_id = $1', [session.userId]);
  assert.deepEqual(rows.map((r) => r.org_id), [other.org]);
});

test('in two orgs: removed from one, the other and the sign-in stay', async () => {
  const { session, token } = await join(acme, 'both@example.com');
  await addMember(t.admin, other.org, 'both@example.com', 'viewer');
  await remove(acme, session.userId);
  assert.equal(await statusOf(session.userId), 'active');
  assert.ok(await w.sessions.lookup(token));
  assert.equal((await signIn.signIn({ email: 'both@example.com', password: PASSWORD })).status, 'done');
  assert.equal((await invites.show({ token: await invite(acme, 'both@example.com') })).accountExists, true, 'a live account still signs in to join');
  await remove(other, session.userId);
  assert.equal(await statusOf(session.userId), 'deleted');
});

test('a suspended membership, something shared with them, or being staff keeps the account', async () => {
  const suspended = (await join(acme, 'paused@example.com')).session.userId;
  await addMember(t.admin, other.org, 'paused@example.com', 'viewer');
  await t.admin.query("update app.memberships set status = 'suspended' where user_id = $1 and org_id = $2", [suspended, other.org]);
  await remove(acme, suspended);
  assert.equal(await statusOf(suspended), 'active');

  const shared = (await join(acme, 'shared@example.com')).session.userId;
  await grantTo(other, shared);
  await remove(acme, shared);
  assert.equal(await statusOf(shared), 'active');

  const staff = (await join(acme, 'staff@example.com')).session.userId;
  await t.admin.query('update app.users set is_platform_staff = true where id = $1', [staff]);
  await remove(acme, staff);
  assert.equal(await statusOf(staff), 'active');
});

test('a live account cannot be taken over with an invitation', async () => {
  await join(acme, 'live@example.com');
  const token = await invite(other, 'live@example.com');
  await assert.rejects(invites.accept({ token, displayName: 'Thief', password: NEXT_PASSWORD }), { code: 'ACCOUNT_EXISTS' });
  assert.equal((await signIn.signIn({ email: 'live@example.com', password: PASSWORD })).status, 'done');
});

test('the job closes what was left behind: not a new account, nor a day-old withdrawal', async () => {
  const stranded = (await join(acme, 'stranded@example.com')).session.userId;
  await t.admin.query('delete from app.memberships where user_id = $1', [stranded]);
  assert.equal(await closer.closeUnused(), 0, 'not a brand new account');
  await t.admin.query("update app.users set created_at = now() - interval '2 hours' where id = $1", [stranded]);
  const grant = await grantTo(other, stranded);
  assert.equal(await closer.closeUnused(), 0, 'something is shared with them');
  await t.admin.query('update app.grants set revoked_at = now() where id = $1', [grant]);
  assert.equal(await closer.closeUnused(), 0, 'withdrawn just now');
  await t.admin.query('update app.grants set revoked_at = $2 where id = $1', [grant, new Date(Date.now() - QUIET_MS - 60_000)]);
  assert.equal(await closer.closeUnused(), 1);
  assert.equal(await statusOf(stranded), 'deleted');
});

test('a failure while closing never fails the removal', async () => {
  const warned = [];
  const broken = createAccountCloser({ sys: { system: async () => { throw new Error('down'); } }, sessions: w.sessions, log: { warn: (m) => warned.push(m) } });
  await broken.afterRemoval('01a2a34f-0000-7000-8000-000000000000');
  assert.equal(warned.length, 1);
});
