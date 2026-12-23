// Sharing by email (spec §12.9 POST /api/orgs/:org/share-email): an address with an account gets a
// cross-org grant at once; an address without one gets an invitation link that, once accepted, makes the
// account (no membership) and gives the grant as the person who shared, with their rights at that moment.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { makeOrg, actorFor, roleId } from './helpers/tenancy-fixture.js';
import { seedUser } from './helpers/db-seed.js';
import { openInvitationWorld, FAST_HASHER, PUBLIC_URL, tokenIn } from './helpers/invitation-world.js';
import { createGrantsService } from '../src/tenancy/grants.js';
import { createInvitations } from '../src/identity/invitations.js';
import { createShareEmail } from '../src/identity/share-email.js';

let w; let t; let acme; let freeOrg; let grants; let shares; let invites; let audits; let viewer;
const sha = (s) => createHash('sha256').update(s, 'utf8').digest();
const PASSWORD = 'correct horse battery staple';
const adminOf = (org) => actorFor(t, org.org, org.admin, { now: Date.now() });
const inDays = (d) => new Date(Date.now() + d * 86400e3).toISOString();
const cameraShare = (email, extra = {}) => ({ email, resource: { type: 'camera', id: acme.cameras[0] }, roleId: viewer,
  validUntil: inDays(30), ...extra });

async function refused(fn) {
  try { await fn(); } catch (err) { return err; }
  assert.fail('expected a refusal');
}
const grantsFor = async (userId) => (await t.admin.query(
  'select * from app.grants where subject_user_id = $1 and revoked_at is null', [userId])).rows;

before(async () => {
  w = await openInvitationWorld();
  t = w.t;
  acme = await makeOrg(t, 'acme-se', { plan: 'business' });
  freeOrg = await makeOrg(t, 'free-se', { plan: 'free' });
  audits = [];
  const audit = { write: async (e) => { audits.push(e); } };
  grants = createGrantsService({ db: t.db, audit });
  shares = createShareEmail({ db: t.db, sys: t.systemFor('src/identity/share-email.js'), grants, throttle: w.throttle,
    publicUrl: PUBLIC_URL, audit });
  invites = createInvitations({ db: t.db, sys: t.systemFor('src/identity/invitations.js'), outbox: w.outbox,
    sessions: w.sessions, throttle: w.throttle, hasher: FAST_HASHER, publicUrl: PUBLIC_URL, audit, shares });
  viewer = await roleId(t.admin, 'viewer');
});
after(() => t.close());

test('an address with an account gets a cross-org grant at once', async () => {
  const outsider = await seedUser(t.admin, 'outsider@elsewhere.test');
  const made = await shares.share(await adminOf(acme), cameraShare('Outsider@Elsewhere.test'));
  assert.deepEqual(Object.keys(made), ['grant']);
  assert.equal(made.grant.subject.type, 'user');
  assert.equal(made.grant.subject.id, outsider);
  assert.deepEqual(made.grant.resource.type, 'camera');
  assert.equal((await grantsFor(outsider)).length, 1);
  assert.equal(audits.at(-1).action, 'grant.create');
});

test('an address without an account gets an invitation link; nothing is given yet', async () => {
  const made = await shares.share(await adminOf(acme), cameraShare('new.friend@example.com'));
  assert.deepEqual(Object.keys(made), ['invitation']);
  const inv = made.invitation;
  assert.equal(inv.email, 'new.friend@example.com');
  assert.ok(inv.link.startsWith(`${PUBLIC_URL}/#/invite?token=`));
  assert.ok(Date.parse(inv.expiresAt) > Date.now() + 6 * 86400e3);
  const { rows: [row] } = await t.admin.query('select token_hash, invited_by, grant_spec from app.share_invitations where id = $1', [inv.id]);
  assert.deepEqual(Buffer.from(row.token_hash), sha(tokenIn(inv.link)));
  assert.equal(row.invited_by, acme.admin);
  assert.equal(row.grant_spec.roleId, viewer);
  assert.equal(audits.at(-1).action, 'share_invitation.create');
  const { rows: users } = await t.admin.query("select 1 from app.users where email = 'new.friend@example.com'");
  assert.equal(users.length, 0, 'no account is made before they accept');
  const page = await invites.show({ token: tokenIn(inv.link), ip: '198.51.100.70' });
  assert.equal(page.kind, 'share');
  assert.equal(page.org.name, 'acme-se');
  assert.equal(page.email, 'new.friend@example.com');
  assert.equal(page.accountExists, false);
  assert.equal(page.requireMfa, false);
});

test('accepting makes the account, gives the grant as the sharer, and joins nothing', async () => {
  const made = await shares.share(await adminOf(acme), cameraShare('joiner@example.com'));
  const token = tokenIn(made.invitation.link);
  const done = await invites.accept({ token, displayName: 'Jo Iner', password: PASSWORD, ip: '198.51.100.71' });
  assert.deepEqual([done.orgId, done.next], [null, 'done']);
  assert.ok(done.made.token, 'signed in');
  assert.equal(done.made.session.activeOrgId, null);
  const { rows: [user] } = await t.admin.query("select id, email_verified_at from app.users where email = 'joiner@example.com'");
  assert.ok(user.email_verified_at);
  const { rows: member } = await t.admin.query('select 1 from app.memberships where user_id = $1', [user.id]);
  assert.equal(member.length, 0);
  const [grant] = await grantsFor(user.id);
  assert.equal(grant.created_by, acme.admin);
  assert.equal(grant.camera_id, acme.cameras[0]);
  assert.equal(grant.role_id, viewer);
  const again = await refused(() => invites.accept({ token, displayName: 'X', password: PASSWORD, ip: '198.51.100.71' }));
  assert.equal(again.code, 'TOKEN_INVALID');
});

test('signed in with the invited address: accepting gives the grant to that account', async () => {
  const made = await shares.share(await adminOf(acme), cameraShare('later@example.com'));
  const later = await seedUser(t.admin, 'later@example.com');
  const wrong = await refused(() => invites.accept({ token: tokenIn(made.invitation.link), principal: { kind: 'user', userId: acme.viewer },
    ip: '198.51.100.72' }));
  assert.equal(wrong.code, 'EMAIL_MISMATCH');
  const done = await invites.accept({ token: tokenIn(made.invitation.link), principal: { kind: 'user', userId: later },
    ip: '198.51.100.72' });
  assert.deepEqual([done.orgId, done.next, done.made], [null, 'done', null]);
  assert.equal((await grantsFor(later)).length, 1);
});

test('the sharer\'s rights are checked again on accepting: lost rights give nothing', async () => {
  const made = await shares.share(await adminOf(acme), cameraShare('too.late@example.com'));
  const operator = await roleId(t.admin, 'operator');
  await t.admin.query('update app.memberships set role_id = $3 where org_id = $1 and user_id = $2', [acme.org, acme.admin, operator]);
  try {
    await invites.accept({ token: tokenIn(made.invitation.link), displayName: 'Too Late', password: PASSWORD, ip: '198.51.100.73' });
    const { rows: [user] } = await t.admin.query("select id from app.users where email = 'too.late@example.com'");
    assert.equal((await grantsFor(user.id)).length, 0);
  } finally {
    const admin = await roleId(t.admin, 'admin');
    await t.admin.query('update app.memberships set role_id = $3 where org_id = $1 and user_id = $2', [acme.org, acme.admin, admin]);
  }
});

test('refusals: no grants.manage, a role above the sharer\'s own, a plan without sharing outside, bad input', async () => {
  const viewerActor = await actorFor(t, acme.org, acme.viewer, { now: Date.now() });
  assert.equal((await refused(() => shares.share(viewerActor, cameraShare('a@example.com')))).code, 'PERMISSION_DENIED');
  const owner = await roleId(t.admin, 'owner');
  const admin = await adminOf(acme);
  const freeAdmin = await adminOf(freeOrg);
  assert.equal((await refused(() => shares.share(admin, cameraShare('b@example.com', { roleId: owner })))).code, 'ESCALATION');
  const free = await refused(() => shares.share(freeAdmin,
    { email: 'c@example.com', resource: { type: 'camera', id: freeOrg.cameras[0] }, roleId: viewer }));
  assert.ok(['NOT_IN_PLAN', 'PERMISSION_DENIED'].includes(free.code), free.code);
  const bad = await refused(() => shares.share(admin, cameraShare('not an email')));
  assert.equal(bad.code, 'VALIDATION');
  assert.ok(bad.details.issues.some((i) => i.path === 'email'));
  const elsewhere = await refused(() => shares.share(admin, { ...cameraShare('d@example.com'), resource: { type: 'camera', id: freeOrg.cameras[0] } }));
  assert.equal(elsewhere.code, 'NOT_FOUND');
});

test('a sharer whose account is turned off gives nothing on accepting', async () => {
  const made = await shares.share(await adminOf(acme), cameraShare('off.sharer@example.com'));
  const status = (s) => t.admin.query('update app.users set status = $2 where id = $1', [acme.admin, s]);
  await status('disabled');
  try {
    await invites.accept({ token: tokenIn(made.invitation.link), displayName: 'Off', password: PASSWORD, ip: '198.51.100.74' });
    const { rows: [u] } = await t.admin.query("select id from app.users where email = 'off.sharer@example.com'");
    assert.deepEqual(await grantsFor(u.id), []);
  } finally { await status('active'); }
});
