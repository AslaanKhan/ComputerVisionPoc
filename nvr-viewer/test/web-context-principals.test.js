// T3.3 request contexts for real principals (spec §9.1): the org from the session or a validated
// X-Nvr-Org, the real can() on the cached snapshot, the database scope from the decision, support
// sessions, principal sources (API keys, guests), and the legacy principal's scope.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openIdentityApp } from './helpers/identity-app.js';
import { seedOrg, seedMembership, ownerRole } from './helpers/db-seed.js';
import { createRequestContexts, NO_ORG_POLICY } from '../src/web/context.js';

const T0 = Date.parse('2026-12-22T10:00:00Z');
let clock = T0;
let w; let acme; let beta; let other; let apiKeyOrg;

before(async () => {
  w = await openIdentityApp({
    now: () => clock,
    sources: [async (req) => (req.headers.authorization === 'Bearer test-key'
      ? { principal: { kind: 'apiKey', apiKey: { id: 'k1', orgId: apiKeyOrg, scopes: new Set(['recorders.read']) } },
        orgId: apiKeyOrg, principalKey: 'key:k1', snapshotUserId: null }
      : null)],
  });
  acme = await seedOrg(w.t.admin, { slug: 'acme', plan: 'business' });
  beta = await seedOrg(w.t.admin, { slug: 'beta', plan: 'business' });
  other = await seedOrg(w.t.admin, { slug: 'other', plan: 'business' });
  apiKeyOrg = other;
  const owner = await ownerRole(w.t.admin);
  const ann = await w.addUser('ann@example.com');
  await seedMembership(w.t.admin, acme, ann, owner);
  await seedMembership(w.t.admin, beta, ann, owner);
  await w.addUser('sam@example.com', { staff: 'super_admin' });
});
after(() => w.close());

/** Signed in; staff finish the sign-in with their second factor (the helper's recovery code). */
const signedIn = (email) => w.signIn(email);

test('the session\'s org is used, and the handler runs in the decision\'s scope', async () => {
  clock = T0;
  const c = await signedIn('ann@example.com');
  const read = await c.call('GET', '/api/probe/read');
  assert.equal(read.status, 200);
  assert.equal(read.body.data.org, acme);
  assert.deepEqual(read.body.data.scope.orgIds, [acme]);
  assert.equal(read.body.data.scope.writeOrgId, null, 'a read does not write');
  assert.deepEqual(read.body.data.stored, read.body.data.scope, 'the async store holds the same scope');
  const write = await c.call('POST', '/api/probe/sensitive', {});
  assert.equal(write.body.data.scope.writeOrgId, acme);
  assert.equal(typeof write.body.data.scope.userId, 'string');
});

test('X-Nvr-Org picks another org the user reaches; one out of reach, or a bad id, is 404', async () => {
  clock = T0;
  const c = await signedIn('ann@example.com');
  const there = await c.call('GET', '/api/probe/read', undefined, { 'X-Nvr-Org': beta });
  assert.equal(there.body.data.org, beta);
  assert.deepEqual(there.body.data.scope.orgIds, [beta]);
  for (const org of [other, 'not-a-uuid', '00000000-0000-4000-8000-000000000000']) {
    const res = await c.call('GET', '/api/probe/signed-in', undefined, { 'X-Nvr-Org': org });
    assert.equal(res.status, 404, org);
    assert.equal(res.body.code, 'NOT_FOUND');
  }
});

test('without an org only platform permissions can pass', async () => {
  clock = T0;
  const c = await signedIn('sam@example.com');
  const read = await c.call('GET', '/api/probe/read');
  assert.equal(read.status, 404);
  assert.equal(read.body.code, 'NOT_FOUND');
  assert.equal(read.headers.get('x-nvr-policy'), NO_ORG_POLICY);
  assert.equal((await c.call('POST', '/api/probe/kill-switch', {})).status, 401, 'TOTP step-up still needed');
  assert.equal((await c.call('GET', '/api/probe/signed-in')).body.data.org, null);
});

test('a live support session pins the org, and an enter session is read-only', async () => {
  clock = Date.now();
  const c = await signedIn('sam@example.com');
  const sid = (await w.t.admin.query("select s.id, s.user_id from app.sessions s join app.users u on u.id = s.user_id where u.email = 'sam@example.com' and s.revoked_at is null order by s.created_at desc limit 1")).rows[0];
  const support = (await w.t.admin.query(`insert into app.support_sessions (staff_user_id, org_id, mode, reason, write_allowed,
      auth_session_id, expires_at) values ($1, $2, 'enter', 'test support session', false, $3, now() + interval '1 hour') returning id`,
  [sid.user_id, acme, sid.id])).rows[0].id;
  await w.t.admin.query('update app.sessions set support_session_id = $2, active_org_id = $3 where id = $1', [sid.id, support, acme]);
  const read = await c.call('GET', '/api/probe/read');
  assert.equal(read.status, 200, read.body.error);
  assert.equal(read.body.data.org, acme);
  const write = await c.call('POST', '/api/probe/sensitive', {});
  assert.equal(write.status, 403);
  assert.equal(write.body.code, 'SUPPORT_READ_ONLY');
  // Security review finding 14: X-Nvr-Org cannot move a support session to another org, not even one the staff
  // member belongs to themselves.
  await seedMembership(w.t.admin, beta, sid.user_id, await ownerRole(w.t.admin));
  const moved = await c.call('GET', '/api/probe/signed-in', undefined, { 'X-Nvr-Org': beta });
  assert.equal(moved.status, 404, 'the support session stays in its own org');
  assert.equal((await c.call('GET', '/api/probe/read', undefined, { 'X-Nvr-Org': acme })).status, 200, 'its own org by name is fine');
  await w.t.admin.query('update app.support_sessions set ended_at = now() where id = $1', [support]);
  assert.equal((await c.call('GET', '/api/probe/read')).status, 404, 'an ended support session gives nothing');
});

test('a principal source (an API key) comes before the cookie and brings its org', async () => {
  clock = T0;
  const c = w.client();
  const res = await c.call('GET', '/api/probe/signed-in', undefined, { Authorization: 'Bearer test-key' });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.kind, 'apiKey');
  assert.equal(res.body.data.org, other);
});

test('the legacy principal\'s scope is the org its rows live in (Postgres mode, auth off)', () => {
  const contexts = createRequestContexts({ legacyOrgId: acme, newRequestId: () => 'r1' });
  const { scope } = contexts.forRequest({ headers: {}, socket: { remoteAddress: '127.0.0.1' } });
  assert.deepEqual({ ...scope }, { orgIds: [acme], writeOrgId: acme, userId: null, requestId: 'r1' });
  const json = createRequestContexts({}).forRequest({ headers: {}, socket: { remoteAddress: '127.0.0.1' } });
  assert.deepEqual([...json.scope.orgIds], []);
});

test('auth without the policy cache is refused at start', () => {
  assert.throws(() => createRequestContexts({ auth: { sessions: {}, cookies: {} } }), /policy cache/);
});
