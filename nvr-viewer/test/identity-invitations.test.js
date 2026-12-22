// Invitations (spec §10.8, §12.9, T3.13): create, resend, revoke and list as an org's member manager
// (members.manage, never beyond their own rights, limit.members), and the public show and accept by
// token (the email must match; a new account takes the sign-up path, with TOTP setup next when the org
// requires 2FA). Tokens are stored hashed; the link goes to the outbox after the invitation commits, and
// back to the admin whenever nothing was emailed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { makeOrg, actorFor, roleId, addMember } from './helpers/tenancy-fixture.js';
import { openInvitationWorld, FAST_HASHER, PUBLIC_URL, tokenIn } from './helpers/invitation-world.js';
import { createInvitations, INVITE_DAYS } from '../src/identity/invitations.js';

let w; let t; let acme; let invites; let audits;
const sha = (token) => createHash('sha256').update(token, 'utf8').digest();
const PASSWORD = 'correct horse battery staple';

const make = (extra = {}) => createInvitations({
  db: t.db, sys: t.systemFor('src/identity/invitations.js'), outbox: w.outbox, sessions: w.sessions,
  throttle: w.throttle, hasher: FAST_HASHER, publicUrl: PUBLIC_URL,
  audit: { write: async (e) => { audits.push(e); } }, ...extra,
});

before(async () => {
  w = await openInvitationWorld();
  t = w.t;
  acme = await makeOrg(t, 'acme', { plan: 'business' });
  audits = [];
  invites = make();
});
after(() => t.close());

/** Runs fn and returns the error it throws (fails when it does not throw). */
async function refused(fn) {
  try { await fn(); } catch (err) { return err; }
  assert.fail('expected a refusal');
}

const ownerOf = (org) => actorFor(t, org.org, org.owner, { now: Date.now() });
const adminOf = (org) => actorFor(t, org.org, org.admin, { now: Date.now() });

test('create stores only the token hash, queues the email and gives the admin the link', async () => {
  await w.clearMail();
  const viewer = await roleId(t.admin, 'viewer');
  const made = await invites.create(await adminOf(acme), { email: 'New.Person@Example.com', roleId: viewer });
  assert.equal(made.email, 'new.person@example.com');
  assert.deepEqual(made.role, { id: viewer, name: 'Viewer' });
  assert.deepEqual(made.groups, []);
  assert.equal(made.emailed, false);
  assert.ok(made.link.startsWith(`${PUBLIC_URL}/#/invite?token=`));
  assert.ok(Math.abs(Date.parse(made.expiresAt) - Date.parse(made.createdAt) - INVITE_DAYS * 86400e3) < 5000);
  const token = tokenIn(made.link);
  const { rows: [row] } = await t.admin.query('select token_hash, invited_by from app.invitations where id = $1', [made.id]);
  assert.deepEqual(Buffer.from(row.token_hash), sha(token));
  assert.equal(row.invited_by, acme.admin);
  const [mail] = await w.mails();
  assert.equal(mail.template, 'invitation');
  assert.equal(mail.to, 'new.person@example.com');
  assert.ok(mail.text.includes(made.link));
  assert.ok(mail.text.includes('acme'));
  assert.equal(audits.at(-1).action, 'invitation.create');
  assert.ok(!JSON.stringify(audits.at(-1)).includes(token));
});

test('with a real mail provider the answer says emailed and leaves the link out', async () => {
  const real = make({ delivers: true });
  const made = await real.create(await adminOf(acme), { email: 'mailed@example.com', roleId: await roleId(t.admin, 'viewer') });
  assert.equal(made.emailed, true);
  assert.equal(made.link, undefined);
});

test('a member already in the org is refused with ALREADY_MEMBER (any letter case)', async () => {
  const err = await refused(async () => invites.create(await adminOf(acme),
    { email: 'VIEWER@acme.test', roleId: await roleId(t.admin, 'viewer') }));
  assert.equal(err.code, 'ALREADY_MEMBER');
  assert.equal(err.status, 409);
});

test('no escalation: an Admin cannot invite an Owner; without members.manage nothing is invited', async () => {
  const esc = await refused(async () => invites.create(await adminOf(acme),
    { email: 'boss@example.com', roleId: await roleId(t.admin, 'owner') }));
  assert.equal(esc.code, 'ESCALATION');
  const operator = await actorFor(t, acme.org, acme.operator, { now: Date.now() });
  const denied = await refused(async () => invites.create(operator,
    { email: 'x@example.com', roleId: await roleId(t.admin, 'viewer') }));
  assert.equal(denied.status, 403);
  const owner = await ownerOf(acme);
  const ok = await invites.create(owner, { email: 'co-owner@example.com', roleId: await roleId(t.admin, 'owner') });
  assert.equal(ok.role.name, 'Owner');
});

test('groups: they must exist here, and joining one must not give more than the inviter holds', async () => {
  const viewer = await roleId(t.admin, 'viewer');
  const { rows: [plain] } = await t.admin.query("insert into app.groups (org_id, name) values ($1, 'Night') returning id", [acme.org]);
  const { rows: [owners] } = await t.admin.query("insert into app.groups (org_id, name) values ($1, 'Owners') returning id", [acme.org]);
  await t.admin.query(`insert into app.grants (org_id, subject_type, subject_group_id, role_id, created_by, resource_type)
    values ($1, 'group', $2, $3, $4, 'org')`, [acme.org, owners.id, await roleId(t.admin, 'owner'), acme.owner]);
  const made = await invites.create(await adminOf(acme), { email: 'grouped@example.com', roleId: viewer, groupIds: [plain.id] });
  assert.deepEqual(made.groups, [{ id: plain.id, name: 'Night' }]);
  const esc = await refused(async () => invites.create(await adminOf(acme),
    { email: 'g2@example.com', roleId: viewer, groupIds: [owners.id] }));
  assert.equal(esc.code, 'ESCALATION');
  const other = await makeOrg(t, 'other-g');
  const { rows: [foreign] } = await t.admin.query("insert into app.groups (org_id, name) values ($1, 'Theirs') returning id", [other.org]);
  const bad = await refused(async () => invites.create(await adminOf(acme),
    { email: 'g3@example.com', roleId: viewer, groupIds: [foreign.id] }));
  assert.equal(bad.code, 'VALIDATION');
});

test('bad input is VALIDATION; a role of another org is VALIDATION', async () => {
  const admin = await adminOf(acme);
  assert.equal((await refused(() => invites.create(admin, { email: 'nope', roleId: acme.org }))).code, 'VALIDATION');
  assert.equal((await refused(() => invites.create(admin, { email: 'a@example.com', roleId: acme.org }))).code, 'VALIDATION');
  assert.equal((await refused(() => invites.create(admin, { email: 'a@example.com', roleId: acme.org, extra: 1 }))).code, 'VALIDATION');
});

test('members and pending invitations count together against limit.members', async () => {
  const pro = await makeOrg(t, 'lim-inv', { plan: 'pro' }); // 4 members, limit 10
  const owner = await ownerOf(pro);
  const viewer = await roleId(t.admin, 'viewer');
  for (let i = 0; i < 6; i += 1) await invites.create(owner, { email: `p${i}@example.com`, roleId: viewer });
  const err = await refused(() => invites.create(owner, { email: 'p6@example.com', roleId: viewer }));
  assert.equal(err.code, 'LIMIT_REACHED');
  assert.deepEqual(err.details, { limit: 10, used: 10 });
  // Inviting a pending address again replaces its invitation: it is not counted twice.
  const again = await invites.create(owner, { email: 'p0@example.com', roleId: viewer });
  assert.equal(again.email, 'p0@example.com');
  const { rows } = await t.admin.query(`select count(*)::int as n from app.invitations
    where org_id = $1 and email = 'p0@example.com' and revoked_at is null`, [pro.org]);
  assert.equal(rows[0].n, 1);
});

test('invitations are limited to a number a day per org (429 RATE_LIMITED)', async () => {
  const few = make({ perDay: 2 });
  const org = await makeOrg(t, 'rate-inv', { plan: 'business' });
  const owner = await ownerOf(org);
  const viewer = await roleId(t.admin, 'viewer');
  await few.create(owner, { email: 'r1@example.com', roleId: viewer });
  await few.create(owner, { email: 'r2@example.com', roleId: viewer });
  const err = await refused(() => few.create(owner, { email: 'r3@example.com', roleId: viewer }));
  assert.equal(err.code, 'RATE_LIMITED');
  assert.equal(err.status, 429);
  assert.ok(err.details.retryAfter > 0);
});

test('list shows pending invitations with role and groups; resend makes a new token and kills the old one', async () => {
  const admin = await adminOf(acme);
  const made = await invites.create(admin, { email: 'resend@example.com', roleId: await roleId(t.admin, 'operator') });
  const list = await invites.list(admin);
  const item = list.find((i) => i.id === made.id);
  assert.deepEqual(Object.keys(item).sort(), ['createdAt', 'email', 'expiresAt', 'groups', 'id', 'role']);
  assert.equal(item.role.name, 'Operator');
  const old = tokenIn(made.link);
  const again = await invites.resend(admin, made.id);
  assert.equal(again.id, made.id);
  assert.notEqual(tokenIn(again.link), old);
  assert.equal((await refused(() => invites.show({ token: old }))).code, 'TOKEN_INVALID');
  assert.equal((await invites.show({ token: tokenIn(again.link) })).email, 'resend@example.com');
});

test('revoke kills the link and drops the invitation from the list', async () => {
  const admin = await adminOf(acme);
  const made = await invites.create(admin, { email: 'revoke@example.com', roleId: await roleId(t.admin, 'viewer') });
  await invites.revoke(admin, made.id);
  assert.ok(!(await invites.list(admin)).some((i) => i.id === made.id));
  assert.equal((await refused(() => invites.show({ token: tokenIn(made.link) }))).code, 'TOKEN_INVALID');
  assert.equal((await refused(() => invites.revoke(admin, made.id))).code, 'NOT_FOUND');
  const other = await makeOrg(t, 'other-r');
  const theirs = await invites.create(await ownerOf(other), { email: 'x@example.com', roleId: await roleId(t.admin, 'viewer') });
  assert.equal((await refused(() => invites.revoke(admin, theirs.id))).code, 'NOT_FOUND');
});

test('an Admin cannot revoke or resend an invitation for a role above their own', async () => {
  const made = await invites.create(await ownerOf(acme), { email: 'owner2@example.com', roleId: await roleId(t.admin, 'owner') });
  const admin = await adminOf(acme);
  assert.equal((await refused(() => invites.revoke(admin, made.id))).code, 'ESCALATION');
  assert.equal((await refused(() => invites.resend(admin, made.id))).code, 'ESCALATION');
});

test('show answers the public page; unknown, malformed and expired tokens are TOKEN_INVALID', async () => {
  const made = await invites.create(await adminOf(acme), { email: 'show@example.com', roleId: await roleId(t.admin, 'viewer') });
  const shown = await invites.show({ token: tokenIn(made.link) });
  assert.deepEqual(shown, {
    kind: 'invitation', org: { id: acme.org, name: 'acme' }, invitedBy: { name: 'admin' }, email: 'show@example.com',
    role: { id: made.role.id, name: 'Viewer' }, expiresAt: made.expiresAt, accountExists: false, requireMfa: false,
  });
  assert.equal((await refused(() => invites.show({ token: 'short' }))).code, 'TOKEN_INVALID');
  assert.equal((await refused(() => invites.show({ token: 'A'.repeat(43) }))).status, 404);
  await t.admin.query("update app.invitations set expires_at = now() - interval '1 minute' where id = $1", [made.id]);
  assert.equal((await refused(() => invites.show({ token: tokenIn(made.link) }))).code, 'TOKEN_INVALID');
});

test('accept, new account: makes a verified account, joins the org and its groups, signs in there', async () => {
  const { rows: [g] } = await t.admin.query("insert into app.groups (org_id, name) values ($1, 'Day') returning id", [acme.org]);
  const made = await invites.create(await adminOf(acme), { email: 'joiner@example.com', roleId: await roleId(t.admin, 'operator'), groupIds: [g.id] });
  const token = tokenIn(made.link);
  const weak = await refused(() => invites.accept({ token, displayName: 'Jo', password: 'short' }));
  assert.equal(weak.code, 'VALIDATION');
  assert.deepEqual(weak.details.problems, ['too_short']);
  assert.equal((await refused(() => invites.accept({ token, displayName: '', password: PASSWORD }))).code, 'VALIDATION');
  const done = await invites.accept({ token, displayName: 'Jo Joiner', password: PASSWORD, ip: '203.0.113.9', userAgent: 'test' });
  assert.equal(done.orgId, acme.org);
  assert.equal(done.next, 'done');
  assert.equal(done.made.session.kind, 'user');
  assert.equal(done.made.session.activeOrgId, acme.org);
  const { rows: [u] } = await t.admin.query(`select u.id, u.display_name, u.email_verified_at, m.role_id, m.invited_by,
      (select count(*)::int from app.group_members gm where gm.user_id = u.id and gm.group_id = $2) as in_group,
      (select count(*)::int from app.password_credentials pc where pc.user_id = u.id) as pw
    from app.users u join app.memberships m on m.user_id = u.id and m.org_id = $1
    where u.email = 'joiner@example.com'`, [acme.org, g.id]);
  assert.equal(u.display_name, 'Jo Joiner');
  assert.ok(u.email_verified_at);
  assert.equal(u.role_id, made.role.id);
  assert.equal(u.invited_by, acme.admin);
  assert.equal(u.in_group, 1);
  assert.equal(u.pw, 1);
  assert.equal((await refused(() => invites.accept({ token, displayName: 'Jo', password: PASSWORD }))).code, 'TOKEN_INVALID');
  assert.equal(audits.at(-1).action, 'invitation.accept');
});

test('accept, new account in an org that requires 2FA: a setup session, next is mfa_setup', async () => {
  const strict = await makeOrg(t, 'strict');
  await t.admin.query(`update app.orgs set security = '{"require2fa": true}' where id = $1`, [strict.org]);
  const made = await invites.create(await ownerOf(strict), { email: 'strict@example.com', roleId: await roleId(t.admin, 'viewer') });
  assert.equal((await invites.show({ token: tokenIn(made.link) })).requireMfa, true);
  const tooLong = await refused(() => invites.accept({ token: tokenIn(made.link), displayName: 'S'.repeat(101), password: PASSWORD }));
  assert.equal(tooLong.code, 'VALIDATION');
  const done = await invites.accept({ token: tokenIn(made.link), displayName: 'S'.repeat(100), password: PASSWORD });
  assert.equal(done.next, 'mfa_setup');
  assert.equal(done.made.session.kind, 'setup');
});

test('accept when signed out and the email has an account: ACCOUNT_EXISTS (sign in first)', async () => {
  const other = await makeOrg(t, 'other-a');
  const made = await invites.create(await adminOf(acme), { email: `viewer@other-a.test`, roleId: await roleId(t.admin, 'viewer') });
  const token = tokenIn(made.link);
  assert.equal((await invites.show({ token })).accountExists, true);
  const err = await refused(() => invites.accept({ token, displayName: 'X', password: PASSWORD }));
  assert.equal(err.code, 'ACCOUNT_EXISTS');
  assert.equal(err.status, 409);
  // Signed in as someone else: EMAIL_MISMATCH. As the invited account: joins, and the session moves there.
  const wrong = await refused(() => invites.accept({ token, principal: { kind: 'user', userId: other.owner } }));
  assert.equal(wrong.code, 'EMAIL_MISMATCH');
  assert.equal(wrong.status, 403);
  const { session } = await w.sessions.create({ userId: other.viewer, amr: ['pwd'], activeOrgId: other.org });
  const done = await invites.accept({ token, principal: { kind: 'user', userId: other.viewer, sessionId: session.id } });
  assert.deepEqual({ orgId: done.orgId, next: done.next, made: done.made }, { orgId: acme.org, next: 'done', made: null });
  const { rows: [s] } = await t.admin.query('select active_org_id from app.sessions where id = $1', [session.id]);
  assert.equal(s.active_org_id, acme.org);
});

test('accept by someone already a member is ALREADY_MEMBER and leaves the invitation unspent', async () => {
  const made = await invites.create(await adminOf(acme), { email: 'later@example.com', roleId: await roleId(t.admin, 'viewer') });
  const userId = await addMember(t.admin, acme.org, 'later@example.com', 'viewer');
  const err = await refused(() => invites.accept({ token: tokenIn(made.link), principal: { kind: 'user', userId } }));
  assert.equal(err.code, 'ALREADY_MEMBER');
  const { rows: [row] } = await t.admin.query('select accepted_at from app.invitations where id = $1', [made.id]);
  assert.equal(row.accepted_at, null);
});

test('the public show and accept are limited per address', async () => {
  const few = make({ publicPerMinute: 2 });
  const ip = '198.51.100.77';
  await refused(() => few.show({ token: 'A'.repeat(43), ip }));
  await refused(() => few.show({ token: 'A'.repeat(43), ip }));
  const err = await refused(() => few.show({ token: 'A'.repeat(43), ip }));
  assert.equal(err.code, 'RATE_LIMITED');
});
