// The admin reset link (spec §12.9): POST /api/orgs/:org/members/:userId/reset-link -> {link, expiresAt}.
// members.manage, never for a member above the admin's own rights, audited in the org. A person who
// also belongs to another org (or is platform staff) is refused: a link from one org's admin must not
// open an account that other orgs rely on.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeOrg, actorFor, addMember } from './helpers/tenancy-fixture.js';
import { openInvitationWorld, PUBLIC_URL } from './helpers/invitation-world.js';
import { callRoute } from './helpers/route-call.js';
import { createRecovery } from '../src/identity/recovery.js';
import { createMemberResetLinks } from '../src/identity/member-reset.js';
import { memberResetRoutes } from '../src/web/member-reset-routes.js';

let w; let t; let acme; let resets; let routes; let audits;

before(async () => {
  w = await openInvitationWorld();
  t = w.t;
  acme = await makeOrg(t, 'acme-m');
  audits = [];
  const recovery = createRecovery({ sys: t.systemFor('src/identity/recovery.js'), outbox: w.outbox, throttle: w.throttle,
    sessions: w.sessions, publicUrl: PUBLIC_URL });
  resets = createMemberResetLinks({ db: t.db, recovery, audit: { write: async (e) => { audits.push(e); } } });
  routes = memberResetRoutes({ resets });
});
after(() => t.close());

async function refused(fn) {
  try { await fn(); } catch (err) { return err; }
  assert.fail('expected a refusal');
}
const actor = (org, userId) => actorFor(t, org.org, userId, { now: Date.now() });

test('an Admin gets a 24-hour reset link for a member, and it is audited in the org', async () => {
  const before = Date.now();
  const out = await resets.issue(await actor(acme, acme.admin), acme.viewer);
  assert.ok(out.link.startsWith(`${PUBLIC_URL}/#/reset?token=`));
  assert.ok(out.expiresAt >= before + 24 * 3600e3 - 1000);
  const { rows } = await t.admin.query("select count(*)::int as n from app.email_tokens where user_id = $1 and purpose = 'reset_password' and used_at is null", [acme.viewer]);
  assert.equal(rows[0].n, 1);
  const entry = audits.find((a) => a.action === 'member.reset_link');
  assert.equal(entry.orgId, acme.org);
  assert.equal(entry.resourceId, acme.viewer);
  assert.ok(!JSON.stringify(audits).includes(out.link.split('token=')[1]));
});

test('no escalation: an Admin cannot get a link for an Owner; an Operator gets none at all', async () => {
  assert.equal((await refused(async () => resets.issue(await actor(acme, acme.admin), acme.owner))).code, 'ESCALATION');
  assert.equal((await refused(async () => resets.issue(await actor(acme, acme.operator), acme.viewer))).status, 403);
});

test('someone who is not a member here is NOT_FOUND', async () => {
  const other = await makeOrg(t, 'other-m');
  assert.equal((await refused(async () => resets.issue(await actor(acme, acme.admin), other.viewer))).code, 'NOT_FOUND');
  assert.equal((await refused(async () => resets.issue(await actor(acme, acme.admin), 'nope'))).code, 'VALIDATION');
});

test('a member who also belongs to another org, or is platform staff, is refused', async () => {
  const other = await makeOrg(t, 'other-m2');
  const both = await addMember(t.admin, acme.org, 'both@example.com', 'viewer');
  await addMember(t.admin, other.org, 'both@example.com', 'owner');
  const err = await refused(async () => resets.issue(await actor(acme, acme.admin), both));
  assert.equal(err.code, 'MEMBER_ELSEWHERE');
  assert.equal(err.status, 403);
  const staff = await addMember(t.admin, acme.org, 'staff@example.com', 'viewer');
  await t.admin.query('update app.users set is_platform_staff = true where id = $1', [staff]);
  assert.equal((await refused(async () => resets.issue(await actor(acme, acme.admin), staff))).code, 'MEMBER_ELSEWHERE');
});

test('the route needs members.manage on the org, checks :org and answers {link, expiresAt}', async () => {
  const path = `/api/orgs/${acme.org}/members/${acme.operator}/reset-link`;
  const route = routes.find((r) => r.method === 'POST' && r.pattern.test(path));
  assert.equal(route.access.perm, 'members.manage');
  const a = await actor(acme, acme.admin);
  const context = { principal: a.principal, snap: a.snapshot, policyCtx: a.ctx, ip: '203.0.113.7' };
  const res = await callRoute(routes, 'POST', path, { body: {}, context });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(Object.keys(res.body.data).sort(), ['expiresAt', 'link']);
  assert.equal(typeof res.body.data.expiresAt, 'number');
  const other = await makeOrg(t, 'other-m3');
  const wrong = await callRoute(routes, 'POST', `/api/orgs/${other.org}/members/${acme.operator}/reset-link`, { body: {}, context });
  assert.equal(wrong.statusCode, 404);
  const owner = await callRoute(routes, 'POST', `/api/orgs/${acme.org}/members/${acme.owner}/reset-link`, { body: {}, context });
  assert.equal(owner.statusCode, 403);
});
