// POST /api/orgs/:org/share-email (spec §12.9): grants.manage on the org; 201 {grant} or 201 {invitation};
// another org in the path is 404; the service's refusals come back in the envelope.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callRoute } from './helpers/route-call.js';
import { shareEmailRoutes } from '../src/web/share-email-routes.js';
import { TenancyError } from '../src/tenancy/errors.js';

const ORG = '0190f000-0000-7000-8000-000000000001';
const context = { principal: { kind: 'user', userId: 'u1' }, snap: { org: { id: ORG } }, policyCtx: { now: 0 } };
const seen = [];
const shares = {
  share: async (actor, body) => {
    seen.push({ actor, body });
    if (body.email === 'bad@example.com') throw new TenancyError('ESCALATION');
    return body.email === 'has@example.com' ? { grant: { id: 'g1' } } : { invitation: { id: 'i1', email: body.email, link: 'L', expiresAt: 'E' } };
  },
};
const routes = shareEmailRoutes({ shares });
const path = `/api/orgs/${ORG}/share-email`;

test('the route needs grants.manage on the org', () => {
  assert.equal(routes[0].access.perm, 'grants.manage');
  assert.equal(routes[0].method, 'POST');
});

test('201 with the grant or the invitation; the body goes to the service as it came', async () => {
  const body = { email: 'has@example.com', resource: { type: 'camera', id: 'c' }, roleId: 'r' };
  const grant = await callRoute(routes, 'POST', path, { body, context });
  assert.equal(grant.statusCode, 201);
  assert.deepEqual(grant.body.data, { grant: { id: 'g1' } });
  assert.deepEqual(seen.at(-1).body, body);
  const invite = await callRoute(routes, 'POST', path, { body: { ...body, email: 'new@example.com' }, context });
  assert.equal(invite.statusCode, 201);
  assert.equal(invite.body.data.invitation.link, 'L');
});

test('refusals come back as the envelope; another org in the path is 404', async () => {
  const res = await callRoute(routes, 'POST', path, { body: { email: 'bad@example.com' }, context });
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'ESCALATION');
  const other = await callRoute(routes, 'POST', '/api/orgs/0190f000-0000-7000-8000-000000000002/share-email', { body: {}, context });
  assert.equal(other.statusCode, 404);
});
