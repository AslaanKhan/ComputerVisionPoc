// T2.4 request contexts for real principals, with the policy cache wired (spec §8.4, §8.5, §9.1), and the
// T3.14 wiring of GET /api/me/capabilities and PUT /api/me/active-org.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openIdentityApp, PASSWORD } from './helpers/identity-app.js';
import { seedOrg, seedMembership, ownerRole } from './helpers/db-seed.js';

const T0 = Date.parse('2026-12-22T10:00:00Z');
let clock = T0;
let w; let ann; let acme; let beta; let other;

before(async () => {
  w = await openIdentityApp({ now: () => clock, withPolicy: true });
  ann = await w.addUser('ann@example.com');
  acme = await seedOrg(w.t.admin, { slug: 'acme', plan: 'business' });
  beta = await seedOrg(w.t.admin, { slug: 'beta', plan: 'business' });
  other = await seedOrg(w.t.admin, { slug: 'other', plan: 'business' });
  const owner = await ownerRole(w.t.admin);
  await seedMembership(w.t.admin, acme, ann, owner);
  await seedMembership(w.t.admin, beta, ann, owner);
});
after(() => w.close());

async function signedIn() {
  const c = w.client();
  const res = await c.call('POST', '/api/auth/sign-in', { email: 'ann@example.com', password: PASSWORD });
  assert.equal(res.status, 200);
  return c;
}

test('a signed-in member is judged by can() on the active org\'s snapshot', async () => {
  clock = T0;
  const c = await signedIn();
  const caps = await c.call('GET', '/api/me/capabilities');
  assert.equal(caps.status, 200);
  assert.equal(caps.body.data.mode, 'member');
  assert.equal(caps.body.data.org.id, acme, 'the first customer org by name');
  assert.ok(caps.body.data.orgPerms.includes('org.settings'));
  assert.match(caps.headers.get('x-nvr-policy'), /^[0-9a-f]{16}$/);
  assert.equal((await c.call('POST', '/api/probe/sensitive', {})).status, 200, 'fresh sign-in: a sensitive permission is allowed');
});

test('ten minutes after sign-in a sensitive permission answers 401 STEP_UP_REQUIRED', async () => {
  clock = T0;
  const c = await signedIn();
  clock = T0 + 11 * 60e3;
  const res = await c.call('POST', '/api/probe/sensitive', {});
  assert.deepEqual([res.status, res.body.code], [401, 'STEP_UP_REQUIRED']);
  assert.equal((await c.call('GET', '/api/probe/signed-in')).status, 200, 'everything else still works');
});

test('PUT /api/me/active-org switches to another of the user\'s orgs, never to someone else\'s', async () => {
  clock = T0;
  const c = await signedIn();
  const res = await c.call('PUT', '/api/me/active-org', { orgId: beta });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.capabilities.org.id, beta);
  assert.equal((await c.call('GET', '/api/me')).body.data.orgs.find((o) => o.isActive).id, beta);
  const refused = await c.call('PUT', '/api/me/active-org', { orgId: other });
  assert.deepEqual([refused.status, refused.body.code], [404, 'NOT_FOUND']);
  assert.equal((await c.call('GET', `/api/me/capabilities?org=${other}`)).status, 404);
  assert.equal((await c.call('GET', `/api/me/capabilities?org=${acme}`)).body.data.org.id, acme);
  assert.equal((await c.call('GET', '/api/me/capabilities?org=nope')).status, 404);
});
