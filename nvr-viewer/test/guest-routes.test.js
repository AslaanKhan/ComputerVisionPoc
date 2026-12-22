// What a guest link's visitor can ask the server (spec §8.5, §9.8, §13): the capability document, cut
// down to the link's cameras and nothing about the org, and the link's own description for the guest
// view. GET /api/me/capabilities used to refuse every guest (userOnly), so every link showed "ended".
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeOrg, actorFor } from './helpers/tenancy-fixture.js';
import { openInvitationWorld, FAST_HASHER, PUBLIC_URL } from './helpers/invitation-world.js';
import { callRoute, fakeRes } from './helpers/route-call.js';
import { createShareLinks } from '../src/tenancy/share-links.js';
import { readSnapshot } from '../src/policy/snapshot.js';
import { capabilityRoutes } from '../src/web/capability-routes.js';
import { guestRoutes } from '../src/web/guest-routes.js';
import { SIGNED_IN } from '../src/web/access-constants.js';

let w; let t; let acme; let links; let caps; let routes; let guest; let pid;
const VERSIONS = Object.freeze({ orgs: {}, platform: 1, user: null });

/** The request context the pipeline builds for a guest: its principal, the org snapshot, the policy clock. */
async function guestContext(found, ip = '198.51.100.40') {
  const now = Date.now();
  const { snapshot } = await t.db.system('policy-load', (q) => readSnapshot(q, { orgId: found.orgId, userId: null, now }));
  return { principal: found.principal, snap: snapshot, versions: VERSIONS, now, ip, policyCtx: { now, ip, requestId: 'r' } };
}

before(async () => {
  w = await openInvitationWorld();
  t = w.t;
  acme = await makeOrg(t, 'acme-gr');
  links = createShareLinks({ db: t.db, sys: t.systemFor('src/tenancy/share-links.js'), publicUrl: PUBLIC_URL,
    throttle: w.throttle, hasher: FAST_HASHER });
  caps = capabilityRoutes({ account: null, sessions: null, policy: null });
  routes = guestRoutes({ shareLinks: links });
  const admin = await actorFor(t, acme.org, acme.admin, { now: Date.now() });
  const made = await links.create(admin, { resource: { type: 'camera', id: acme.cameras[1] }, permissions: ['live.view'],
    validUntil: new Date(Date.now() + 86400e3).toISOString(), label: 'Gate for the plumber' });
  guest = await links.guestFor((await links.open({ token: made.url.split('/s/')[1], ip: '198.51.100.40' })).token);
  ({ rows: [{ pid }] } = await t.admin.query('select trim(public_id::text) as pid from app.recorders where id = $1', [acme.recorder]));
});
after(() => t.close());

test('a guest gets a capability document: mode guest, the link\'s camera only, nothing about the org', async () => {
  const res = await callRoute(caps, 'GET', '/api/me/capabilities', { context: await guestContext(guest) });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const doc = res.body.data;
  assert.equal(doc.mode, 'guest');
  assert.equal(doc.user, null);
  assert.deepEqual(doc.cameraPerms, { [`${pid}:2`]: ['live.view'] });
  assert.deepEqual(doc.orgPerms, []);
  assert.deepEqual(doc.recorderPerms, {});
  assert.deepEqual(doc.visible, { recorders: [pid] });
  assert.ok(Number.isFinite(doc.constraints.until), 'the link\'s end');
  assert.deepEqual([doc.features, doc.limits, doc.featureWhyOff, doc.platformPerms], [{}, {}, {}, []]);
  assert.deepEqual(doc.org, { id: acme.org, name: null, kind: null, plan: null, status: null });
});

test('a guest asking about another org gets 404; an API key is still refused', async () => {
  const ctx = await guestContext(guest);
  const route = caps.find((r) => r.method === 'GET');
  const other = fakeRes();
  await route.handler({ res: other, url: new URL(`http://x/api/me/capabilities?org=${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}`), context: ctx });
  assert.equal(other.statusCode, 404);
  const key = await callRoute(caps, 'GET', '/api/me/capabilities', { context: { ...ctx, principal: { kind: 'apiKey', apiKey: { id: 'k' } } } });
  assert.equal(key.statusCode, 403);
  const active = await callRoute(caps, 'PUT', '/api/me/active-org', { body: { orgId: acme.org }, context: ctx });
  assert.equal(active.statusCode, 403, 'switching orgs stays for people');
});

test('GET /api/guest/link: the guest\'s own link; anyone else gets 404', async () => {
  const route = routes.find((r) => r.pattern.test('/api/guest/link'));
  assert.equal(route.access, SIGNED_IN);
  const res = await callRoute(routes, 'GET', '/api/guest/link', { context: await guestContext(guest) });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.kind, 'camera');
  assert.equal(res.body.data.label, 'Gate for the plumber');
  assert.equal(res.body.data.expiresAt, new Date(guest.expiresAt).toISOString());
  assert.equal(res.body.data.clip, null);
  const user = await callRoute(routes, 'GET', '/api/guest/link', { context: { principal: { kind: 'user', userId: acme.admin } } });
  assert.equal(user.statusCode, 404);
});
