// The PLAT lane's HTTP routes (spec §12.3, §12.4, §12.9) behind the real access layer and request contexts
// (identity-app.js: real sign-in, real can() on PGlite). The services are fakes that record their calls,
// except one real support session, which shows the cookie rotation and the banner's routes end to end.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openIdentityApp, PASSWORD } from './helpers/identity-app.js';
import { seedOrg, seedMembership, ownerRole } from './helpers/db-seed.js';
import { platformRoutes } from '../src/web/platform-routes.js';
import { auditRoutes } from '../src/web/audit-routes.js';
import { supportRoutes } from '../src/web/support-routes.js';
import { integratorRoutes } from '../src/web/integrator-routes.js';
import { orgSupportRoutes } from '../src/web/org-support-routes.js';
import { createSupportSessions } from '../src/platform/support-sessions.js';
import { TenancyError } from '../src/tenancy/errors.js';

const T0 = Date.parse('2026-12-22T10:00:00Z');
const MIN = 60e3;
let clock = T0;
let w; let acme; let secure;
const calls = [];
/** Per "service.method": the answer (a function of the arguments may also throw). */
const answers = new Map();
const real = {};

/** A service whose every method records (name, args) and gives the configured answer. */
const fake = (service) => new Proxy({}, { get: (_t, method) => async (...args) => {
  calls.push({ name: `${service}.${String(method)}`, args });
  const answer = answers.get(`${service}.${String(method)}`);
  return typeof answer === 'function' ? answer(...args) : answer ?? { ok: true };
} });
/** The real support sessions, built once the database exists. */
const lateSessions = new Proxy({}, { get: (_t, method) => (...args) => real.sessions[method](...args) });

before(async () => {
  w = await openIdentityApp({
    now: () => clock,
    extendIdentity: (core) => ({ routes: [
      ...platformRoutes({ orgs: fake('orgs'), deletion: fake('deletion'), features: fake('features'), staff: fake('staff') }),
      // GET /api/platform/audit is the audit routes' one (src/web/audit-routes.js), as the server mounts it.
      ...auditRoutes({ auditLog: fake('auditLog'), platformAudit: fake('audit') }),
      ...supportRoutes({ sessions: lateSessions, integrators: fake('integrators'), cookies: core.cookies }),
      ...integratorRoutes({ integrators: fake('integrators'), fleet: fake('fleet'), cookies: core.cookies }),
      ...orgSupportRoutes({ support: fake('support'), approvals: fake('approvals') }),
    ] }),
  });
  real.sessions = createSupportSessions({ sys: w.t.systemFor('src/platform/support-sessions.js') });
  acme = await seedOrg(w.t.admin, { slug: 'acme', plan: 'business' });
  secure = await seedOrg(w.t.admin, { slug: 'secure', kind: 'integrator', plan: 'integrator' });
  const owner = await ownerRole(w.t.admin);
  await seedMembership(w.t.admin, acme, await w.addUser('ann@example.com'), owner);
  await seedMembership(w.t.admin, secure, await w.addUser('ivy@example.com'), owner);
  await w.addUser('sam@example.com', { staff: 'super_admin' });
});
after(() => w.close());

async function signedIn(email) {
  const c = w.client();
  assert.equal((await c.call('POST', '/api/auth/sign-in', { email, password: PASSWORD })).status, 200);
  return c;
}
const reset = () => { calls.length = 0; answers.clear(); clock = T0; };
const last = (name) => calls.filter((c) => c.name === name).at(-1);
const sessionCookie = (res) => res.headers.getSetCookie().find((line) => line.startsWith(`${w.identity.cookies.names.session}=`));

test('platform routes: staff only; the query and body reach the service with the staff actor', async () => {
  reset();
  const ann = await signedIn('ann@example.com');
  const denied = await ann.call('GET', '/api/platform/orgs');
  assert.deepEqual([denied.status, denied.body.code], [403, 'PERMISSION_DENIED']);
  assert.equal(calls.length, 0);

  const sam = await signedIn('sam@example.com');
  answers.set('orgs.list', { items: [{ id: acme }], nextCursor: null });
  const list = await sam.call('GET', '/api/platform/orgs?q=ac&kind=business&limit=5');
  assert.deepEqual([list.status, list.body.data.items[0].id], [200, acme]);
  const [actor, input] = last('orgs.list').args;
  assert.deepEqual(input, { q: 'ac', kind: 'business', limit: 5 });
  assert.equal(actor.principal.staff.roleKey, 'super_admin');
  assert.equal(typeof actor.ctx.now, 'number');

  const made = await sam.call('POST', '/api/platform/orgs', { name: 'Gamma', slug: 'gamma', kind: 'business', plan: 'pro', ownerEmail: 'g@x.test' });
  assert.equal(made.status, 201);
  assert.equal(last('orgs.create').args[1].slug, 'gamma');
  const del = await sam.call('DELETE', `/api/platform/orgs/${acme}`, { confirmSlug: 'acme', reason: 'customer left' });
  assert.equal(del.status, 200);
  assert.deepEqual(last('deletion.schedule').args.slice(1), [acme, { confirmSlug: 'acme', reason: 'customer left' }]);
  assert.equal((await sam.call('POST', `/api/platform/orgs/${acme}/restore`, { reason: 'came back' })).status, 200);
  assert.ok(last('deletion.restore'));
  assert.equal((await sam.call('POST', '/api/platform/orgs', [1, 2])).body.code, 'VALIDATION', 'an object body only');
  // "View as…" lists the org's people from the staff side (contract audit item 1).
  answers.set('orgs.members', { items: [{ userId: 'u-1', name: 'Ann' }], truncated: false });
  const people = await sam.call('GET', `/api/platform/orgs/${acme}/members?q=an&limit=20`);
  assert.deepEqual([people.status, people.body.data.items[0].name], [200, 'Ann']);
  assert.deepEqual(last('orgs.members').args.slice(1), [acme, { q: 'an', limit: 20 }]);
  assert.equal((await ann.call('GET', `/api/platform/orgs/${acme}/members`)).status, 403);
});

test('platform routes: step-up from can() (401), passkey-only switches, service errors in the envelope', async () => {
  reset();
  const sam = await signedIn('sam@example.com');
  const kill = await sam.call('PUT', '/api/platform/switches/live.talk', { enabled: false, reason: 'incident 7' });
  assert.deepEqual([kill.status, kill.body.code], [401, 'STEP_UP_REQUIRED'], 'a password sign-in is not enough for a kill switch');
  assert.equal(last('features.setKillSwitch'), undefined);

  clock = T0 + 11 * MIN;
  const stale = await sam.call('DELETE', `/api/platform/orgs/${acme}`, { confirmSlug: 'acme', reason: 'customer left' });
  assert.deepEqual([stale.status, stale.body.code], [401, 'STEP_UP_REQUIRED']);
  assert.equal((await sam.call('GET', '/api/platform/features')).status, 200, 'reads need no step-up');

  clock = T0;
  answers.set('deletion.schedule', () => { throw new TenancyError('HAS_CUSTOMERS', { status: 409, details: { customers: 2 } }); });
  const refused = await sam.call('DELETE', `/api/platform/orgs/${secure}`, { confirmSlug: 'secure', reason: 'customer left' });
  assert.deepEqual([refused.status, refused.body.code, refused.body.details], [409, 'HAS_CUSTOMERS', { customers: 2 }]);
});

test('plan features: {limit} sets a limit, {on} a switch; overrides and the staff list', async () => {
  reset();
  const sam = await signedIn('sam@example.com');
  await sam.call('PUT', '/api/platform/plans/pro/features/limit.recorders', { limit: 5 });
  assert.deepEqual(last('features.setPlanLimit').args[1], { planKey: 'pro', featureKey: 'limit.recorders', limit: 5 });
  await sam.call('PUT', '/api/platform/plans/pro/features/live.talk', { on: true, confirm: true });
  assert.deepEqual(last('features.setPlanSwitch').args[1], { on: true, confirm: true, planKey: 'pro', featureKey: 'live.talk' });
  await sam.call('PUT', `/api/platform/orgs/${acme}/overrides/live.talk`, { on: false, reason: 'trial ended' });
  assert.deepEqual(last('features.setOrgOverride').args[1], { on: false, reason: 'trial ended', orgId: acme, featureKey: 'live.talk' });
  const cleared = await sam.call('DELETE', `/api/platform/orgs/${acme}/overrides/live.talk`);
  assert.deepEqual([cleared.status, cleared.body], [204, null]);
  assert.equal((await sam.call('GET', '/api/platform/staff')).status, 200);
  answers.set('audit.list', { items: [], nextCursor: null });
  assert.equal((await sam.call('GET', '/api/platform/audit?action=support.&limit=20')).status, 200);
  assert.equal(last('audit.list').args[1].action, 'support.');
});

test('integrator routes: customers.manage in an integrator org, :org checked, the cookie on enter', async () => {
  reset();
  const ann = await signedIn('ann@example.com');
  assert.equal((await ann.call('GET', `/api/orgs/${acme}/children`)).status, 403, 'not in a business plan');

  const ivy = await signedIn('ivy@example.com');
  answers.set('integrators.listChildren', [{ org: { id: acme, name: 'acme', kind: 'business', planKey: 'pro', status: 'active' }, usage: { recorders: 1 } }]);
  const kids = await ivy.call('GET', `/api/orgs/${secure}/children`);
  assert.equal(kids.status, 200);
  assert.deepEqual(kids.body.data[0].org.plan, 'pro', 'the UI reads plan');
  assert.equal((await ivy.call('GET', `/api/orgs/${acme}/children`)).status, 404, 'another org in the path');

  await ivy.call('PUT', `/api/orgs/${secure}/children/${acme}/overrides/live.talk`, { on: false, reason: 'not paid' });
  assert.deepEqual(last('integrators.setChildOverride').args.slice(1), [acme, { on: false, reason: 'not paid', featureKey: 'live.talk' }]);
  assert.equal((await ivy.call('DELETE', `/api/orgs/${secure}/children/${acme}/overrides/live.talk`)).status, 204);

  assert.equal((await ivy.call('GET', `/api/orgs/${secure}/fleet`)).status, 200);
  const token = 'A'.repeat(43);
  answers.set('integrators.enterChild', { session: { id: 's1', orgId: acme }, token });
  const entered = await ivy.call('POST', `/api/orgs/${secure}/children/${acme}/enter`, { reason: 'camera 3 is down' });
  assert.deepEqual([entered.status, entered.body.data], [201, { session: { id: 's1', orgId: acme } }], 'the token never in the body');
  assert.match(sessionCookie(entered), new RegExp(`=${token};.*HttpOnly`));
  assert.deepEqual(last('integrators.enterChild').args[1], { reason: 'camera 3 is down', orgId: acme });
});

test('the banner: someone who is not staff goes to the integrator service', async () => {
  reset();
  const ivy = await signedIn('ivy@example.com');
  const id = '0190a000-0000-7000-8000-000000000001';
  answers.set('integrators.leave', { session: { id }, token: null });
  assert.equal((await ivy.call('POST', `/api/platform/support-sessions/${id}/end`, {})).status, 200);
  assert.deepEqual(last('integrators.leave').args.slice(1), [id]);
  answers.set('integrators.elevateChild', { id, writeAllowed: true });
  assert.equal((await ivy.call('POST', `/api/platform/support-sessions/${id}/elevate`, { reason: 'fix' })).status, 200);
});

test('approval needed: 202 with the request id, whether it was already pending, and when it lapses', async () => {
  reset();
  const saved = real.sessions;
  const expiresAt = '2026-12-23T10:00:00.000Z';
  real.sessions = { start: async () => ({ pending: { approvalRequestId: 'ar-1', expiresAt, existing: true } }) };
  try {
    const sam = await signedIn('sam@example.com');
    const res = await sam.call('POST', '/api/platform/support-sessions', { orgId: acme, mode: 'enter', reason: 'ticket 7' });
    assert.equal(res.status, 202);
    assert.deepEqual(res.body.data, { approvalRequestId: 'ar-1', existing: true, expiresAt });
    assert.equal(sessionCookie(res), undefined, 'no session cookie while waiting');
  } finally {
    real.sessions = saved;
  }
});

test('a real support session: started with a new cookie, pinned to the org, elevated and ended from the banner', async () => {
  reset();
  const sam = await signedIn('sam@example.com');
  const before = sam.jar.get(w.identity.cookies.names.session);
  const start = await sam.call('POST', '/api/platform/support-sessions', { orgId: acme, mode: 'enter', reason: 'customer ticket 77: no video' });
  assert.equal(start.status, 201, JSON.stringify(start.body));
  assert.ok(sessionCookie(start));
  assert.notEqual(sam.jar.get(w.identity.cookies.names.session), before, 'the token rotates');
  const id = start.body.data.session.id;
  assert.equal((await sam.call('GET', '/api/probe/read')).body.data.org, acme, 'the request is in the org now');

  const orgSide = await sam.call('GET', `/api/orgs/${acme}/support-sessions`);
  assert.deepEqual([orgSide.status, orgSide.body.code], [403, 'PERMISSION_DENIED'], 'support never approves its own access');
  assert.equal(calls.length, 0);
  assert.equal((await sam.call('POST', '/api/platform/support-sessions', { orgId: acme, mode: 'enter', reason: 'a second one at once' })).status, 403);

  const up = await sam.call('POST', `/api/platform/support-sessions/${id}/elevate`, { reason: 'fix' });
  assert.deepEqual([up.status, up.body.data.writeAllowed], [200, true]);
  const end = await sam.call('POST', `/api/platform/support-sessions/${id}/end`, {});
  assert.deepEqual([end.status, end.body.data.session.endedReason], [200, 'ended']);
  assert.ok(sessionCookie(end));
  assert.equal((await sam.call('GET', '/api/probe/signed-in')).body.data.org, null, 'back in their own context');
});

test('org side: support sessions and approval requests in the org, not another', async () => {
  reset();
  const ann = await signedIn('ann@example.com');
  answers.set('support.list', { items: [] });
  assert.equal((await ann.call('GET', `/api/orgs/${acme}/support-sessions?live=true`)).status, 200);
  assert.deepEqual(last('support.list').args[1], { live: true });
  const id = '0190a000-0000-7000-8000-000000000002';
  await ann.call('POST', `/api/orgs/${acme}/support-sessions/${id}/end`, { reason: 'not asked for' });
  assert.deepEqual(last('support.end').args.slice(1), [id, { reason: 'not asked for' }]);
  assert.equal((await ann.call('GET', `/api/orgs/${secure}/support-sessions`)).status, 404);
  const approvals = await ann.call('GET', `/api/orgs/${acme}/approval-requests`);
  assert.equal(approvals.status === 200 || approvals.body.code === 'NOT_IN_PLAN', true, 'support.approve or not in this plan');
});
