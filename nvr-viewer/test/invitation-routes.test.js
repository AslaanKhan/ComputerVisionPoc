// The invitation routes (spec §12.9): access declarations, the :org check, the answer shapes, the
// error codes the UI reads, and the session cookie on a new account's accept.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeOrg, actorFor, roleId } from './helpers/tenancy-fixture.js';
import { openInvitationWorld, FAST_HASHER, PUBLIC_URL, tokenIn } from './helpers/invitation-world.js';
import { callRoute } from './helpers/route-call.js';
import { createInvitations } from '../src/identity/invitations.js';
import { invitationRoutes } from '../src/web/invitation-routes.js';
import { createCookieJar, cookieSettings } from '../src/identity/cookies.js';
import { PUBLIC } from '../src/web/access-constants.js';

let w; let t; let acme; let routes; let viewerRole;

before(async () => {
  w = await openInvitationWorld();
  t = w.t;
  acme = await makeOrg(t, 'acme-r');
  viewerRole = await roleId(t.admin, 'viewer');
  const invitations = createInvitations({ db: t.db, sys: t.systemFor('src/identity/invitations.js'), outbox: w.outbox,
    sessions: w.sessions, throttle: w.throttle, hasher: FAST_HASHER, publicUrl: PUBLIC_URL });
  routes = invitationRoutes({ invitations, cookies: createCookieJar(cookieSettings()) });
});
after(() => t.close());

/** The request context the pipeline builds for a signed-in member of the org. */
async function contextOf(org, userId) {
  const actor = await actorFor(t, org.org, userId, { now: Date.now() });
  return { principal: actor.principal, snap: actor.snapshot, policyCtx: actor.ctx, ip: '203.0.113.5' };
}
const base = (org) => `/api/orgs/${org.org}/invitations`;

test('the admin routes need members.manage on the org; show and accept are public', () => {
  const find = (method, path) => routes.find((r) => r.method === method && r.pattern.test(path));
  for (const [method, path] of [['GET', base(acme)], ['POST', base(acme)], ['POST', `${base(acme)}/x/resend`], ['DELETE', `${base(acme)}/x`]]) {
    assert.equal(find(method, path).access.perm, 'members.manage', `${method} ${path}`);
  }
  assert.equal(find('GET', '/api/invitations/abc').access, PUBLIC);
  assert.equal(find('POST', '/api/invitations/abc/accept').access, PUBLIC);
});

test('create answers 201 with the link while nothing is emailed; list, resend and delete work', async () => {
  const context = await contextOf(acme, acme.admin);
  const made = await callRoute(routes, 'POST', base(acme), { body: { email: 'r1@example.com', roleId: viewerRole }, context });
  assert.equal(made.statusCode, 201);
  assert.equal(made.body.data.emailed, false);
  assert.ok(made.body.data.link.includes('/#/invite?token='));
  const list = await callRoute(routes, 'GET', base(acme), { context });
  assert.ok(list.body.data.some((i) => i.id === made.body.data.id));
  const again = await callRoute(routes, 'POST', `${base(acme)}/${made.body.data.id}/resend`, { body: {}, context });
  assert.equal(again.statusCode, 200);
  assert.notEqual(again.body.data.link, made.body.data.link);
  const gone = await callRoute(routes, 'DELETE', `${base(acme)}/${made.body.data.id}`, { context });
  assert.equal(gone.statusCode, 204);
  const twice = await callRoute(routes, 'DELETE', `${base(acme)}/${made.body.data.id}`, { context });
  assert.equal(twice.statusCode, 404);
  assert.equal(twice.body.code, 'NOT_FOUND');
});

test('another org in the path is 404; refusals keep their codes', async () => {
  const other = await makeOrg(t, 'other-r');
  const context = await contextOf(acme, acme.admin);
  const wrong = await callRoute(routes, 'GET', base(other), { context });
  assert.equal(wrong.statusCode, 404);
  const member = await callRoute(routes, 'POST', base(acme), { body: { email: 'viewer@acme-r.test', roleId: viewerRole }, context });
  assert.equal(member.statusCode, 409);
  assert.equal(member.body.code, 'ALREADY_MEMBER');
  const bad = await callRoute(routes, 'POST', base(acme), { body: { email: 'nope', roleId: viewerRole }, context });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.body.code, 'VALIDATION');
  const esc = await callRoute(routes, 'POST', base(acme), { body: { email: 'o@example.com', roleId: await roleId(t.admin, 'owner') }, context });
  assert.equal(esc.statusCode, 403);
});

test('show and accept: a new account gets a session cookie and joins; weak passwords are worded plainly', async () => {
  const context = await contextOf(acme, acme.admin);
  const made = await callRoute(routes, 'POST', base(acme), { body: { email: 'new-r@example.com', roleId: viewerRole }, context });
  const token = tokenIn(made.body.data.link);
  const shown = await callRoute(routes, 'GET', `/api/invitations/${token}`, { context: { principal: { kind: 'anonymous' } } });
  assert.equal(shown.statusCode, 200);
  assert.equal(shown.body.data.email, 'new-r@example.com');
  const anon = { principal: { kind: 'anonymous' } };
  const weak = await callRoute(routes, 'POST', `/api/invitations/${token}/accept`, { body: { displayName: 'New', password: 'short' }, context: anon });
  assert.equal(weak.statusCode, 400);
  assert.equal(weak.body.code, 'VALIDATION');
  assert.equal(weak.body.error, 'Use at least 12 characters.');
  assert.deepEqual(weak.body.details, { issues: [{ path: 'password', message: 'Use at least 12 characters.' }] });
  const done = await callRoute(routes, 'POST', `/api/invitations/${token}/accept`, { body: { displayName: 'New', password: 'correct horse battery staple' }, context: anon });
  assert.equal(done.statusCode, 200);
  assert.deepEqual(done.body.data, { orgId: acme.org, next: 'done' });
  assert.ok(String(done.headers['set-cookie']).includes('nvr_sid'));
  const used = await callRoute(routes, 'GET', `/api/invitations/${token}`, { context: anon });
  assert.equal(used.statusCode, 404);
  assert.equal(used.body.code, 'TOKEN_INVALID');
});

test('accept signed in as another address is 403 EMAIL_MISMATCH, with no cookie', async () => {
  const context = await contextOf(acme, acme.admin);
  const made = await callRoute(routes, 'POST', base(acme), { body: { email: 'someone@example.com', roleId: viewerRole }, context });
  const token = tokenIn(made.body.data.link);
  const res = await callRoute(routes, 'POST', `/api/invitations/${token}/accept`, { body: {}, context: { principal: { kind: 'user', userId: acme.viewer } } });
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'EMAIL_MISMATCH');
  assert.equal(res.headers['set-cookie'], undefined);
});
