// T5.5: support access approvals on the real schema, with the tenancy world.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openTestDb } from './helpers/test-db.js';
import { buildTenancy, DAY } from './fixtures/tenancy.js';
import { createSupportSessions } from '../src/platform/support-sessions.js';
import { createOrgApprovals, createSupportGate, expireApprovals } from '../src/platform/approvals.js';
import { readSnapshot } from '../src/policy/snapshot.js';

const HOUR = 3600e3;
const NOW = DAY + 2 * HOUR;
const PUBLIC_URL = 'https://nvr.example.test';
let t;
let world;
let sessions;
let approvals;
const audit = [];
const mail = [];
const auth = {};

before(async () => {
  t = await openTestDb();
  world = await buildTenancy(t);
  const { acme, beta, secureco } = world.ids.orgs;
  // Acme's parent is a ceiling too: the feature is turned on for both.
  for (const org of [secureco, acme]) {
    await t.admin.query(`insert into app.org_feature_overrides (org_id, feature_key, enabled, reason, set_by)
      values ($1, 'support.approvalRequired', true, 'enterprise trial', $2)`, [org, world.ids.users.super]);
  }
  await t.admin.query(`update app.orgs set security = security || '{"supportApprovalRequired": true}' where id = any($1::uuid[])`,
    [[acme, beta]]);
  const sinks = { audit: { write: (e) => { audit.push(e); } }, notify: { enqueue: async (_q, n) => { mail.push(n); } } };
  sessions = createSupportSessions({ sys: t.systemFor('src/platform/support-sessions.js'), ...sinks,
    gate: createSupportGate({ publicUrl: PUBLIC_URL, ...sinks }) });
  approvals = createOrgApprovals({ db: t.db, audit: sinks.audit });
  for (const name of ['super', 'padmin', 'support']) {
    auth[name] = (await one(`insert into app.sessions (token_hash, kind, user_id, auth_at, security_version,
      idle_expires_at, absolute_expires_at) values ($1, 'user', $2, $3, 1, $4, $4) returning id`,
    [randomBytes(32), world.ids.users[name], new Date(NOW - 60e3), new Date(NOW + 48 * HOUR)])).id;
  }
});
after(async () => { await t?.close(); });

async function one(sql, params) { return (await t.admin.query(sql, params)).rows[0]; }
const staff = async (name) => ({ principal: { ...(await world.principal(name, { at: NOW })), sessionId: auth[name] },
  ctx: { now: NOW, ip: '203.0.113.7' } });
async function member(name, orgKey = 'acme') {
  const orgId = world.ids.orgs[orgKey];
  const userId = world.ids.users[name];
  const { snapshot } = await t.systemFor('src/policy/snapshot.js').system('policy-load',
    (q) => readSnapshot(q, { orgId, userId, now: NOW }));
  return { principal: { kind: 'user', userId, authAt: NOW - 60e3, amr: ['pwd'] }, snapshot, ctx: { now: NOW, ip: '203.0.113.7' } };
}
const code = async (promise) => promise.then(() => 'OK', (err) => err.code ?? err.message);
const enter = (orgKey, extra = {}) => ({ orgId: world.ids.orgs[orgKey], mode: 'enter', reason: 'customer ticket 77: no video', ...extra });
const status = async (id) => (await one('select status from app.approval_requests where id = $1', [id])).status;

test('no approval needed: the setting off, or the feature not in the plan', async () => {
  const r = await sessions.start(await staff('super'), enter('moreyeahs'));
  assert.ok(r.session && !r.pending);
  await sessions.end({ ...(await staff('super')) }, r.session.id);
  const beta = await sessions.start(await staff('padmin'), enter('beta'));
  assert.ok(beta.session, 'Beta turned the setting on, but its plan lacks the feature');
  await sessions.end(await staff('padmin'), beta.session.id);
});

test('approval required: a pending request, the approvers emailed, approve, then the session uses it once', async () => {
  mail.length = 0; // earlier tests' sessions emailed the Owners (support_access)
  const first = await sessions.start(await staff('support'), enter('acme'));
  assert.equal(first.session, undefined);
  const { approvalRequestId: id, existing } = first.pending;
  assert.equal(existing, false);
  assert.equal(await status(id), 'pending');
  assert.equal((await one('select count(*)::int as n from app.support_sessions where approval_request_id = $1', [id])).n, 0);
  assert.deepEqual(mail.filter((m) => m.template === 'approval_request').map((m) => m.to).sort(),
    ['acme-admin@x.test', 'acme-owner@x.test']);
  assert.equal(mail[0].params.link, `${PUBLIC_URL}/#/settings/security`);
  const again = await sessions.start(await staff('support'), enter('acme'));
  assert.deepEqual([again.pending.approvalRequestId, again.pending.existing, mail.length], [id, true, 2]);

  assert.equal(await code(approvals.approve(await member('acme-viewer'), id)), 'PERMISSION_DENIED');
  assert.deepEqual((await approvals.list(await member('acme-owner'), { status: 'pending' })).map((a) => a.id), [id]);
  const ok = await approvals.approve(await member('acme-owner'), id, { note: 'go ahead' });
  assert.deepEqual([ok.status, ok.decisionNote, Date.parse(ok.expiresAt)], ['approved', 'go ahead', NOW + HOUR]);
  assert.equal(await code(approvals.deny(await member('acme-owner'), id)), 'NOT_FOUND', 'no longer pending');

  const sup = await staff('support');
  for (const [name, extra] of [['write not approved', { write: true }], ['longer than approved', { minutes: 90 }]]) {
    assert.equal(await code(sessions.start(sup, enter('acme', { approvalRequestId: id, ...extra }))), 'APPROVAL_INVALID', name);
  }
  assert.equal(await code(sessions.start(await staff('padmin'), enter('acme', { approvalRequestId: id }))), 'APPROVAL_INVALID',
    'another staff member');
  const started = await sessions.start(sup, enter('acme', { approvalRequestId: id, minutes: 45 }));
  assert.equal(started.session.approvalRequestId, id);
  assert.equal(await status(id), 'used');
  await sessions.end(sup, started.session.id);
  assert.equal(await code(sessions.start(sup, enter('acme', { approvalRequestId: id }))), 'APPROVAL_INVALID', 'used once');
  assert.ok(audit.some((e) => e.action === 'support.approval.approve' && e.orgId === world.ids.orgs.acme));
});

test('elevating a read-only session needs its own approval, one that covers write (spec §11.4)', async () => {
  const sup = await staff('support');
  const asked = await sessions.start(sup, enter('acme', { minutes: 30 }));
  await approvals.approve(await member('acme-owner'), asked.pending.approvalRequestId);
  const { session } = await sessions.start(sup, enter('acme', { minutes: 30, approvalRequestId: asked.pending.approvalRequestId }));
  assert.equal(session.writeAllowed, false);

  mail.length = 0;
  const first = await sessions.elevate(sup, session.id, { reason: 'reset the Gate camera stream' });
  assert.ok(first.pending, 'no write without the org saying yes');
  const writeId = first.pending.approvalRequestId;
  assert.equal(first.pending.existing, false);
  assert.equal((await one('select write_allowed from app.support_sessions where id = $1', [session.id])).write_allowed, false);
  const payload = (await one('select payload from app.approval_requests where id = $1', [writeId])).payload;
  assert.deepEqual([payload.mode, payload.write, payload.minutes], ['enter', true, 30]);
  assert.ok(mail.some((m) => m.template === 'approval_request' && /make changes/.test(m.params.action)));
  const again = await sessions.elevate(sup, session.id, { reason: 'reset the Gate camera stream' });
  assert.deepEqual([again.pending.approvalRequestId, again.pending.existing], [writeId, true]);

  assert.equal(await code(sessions.elevate(sup, session.id, { reason: 'x', approvalRequestId: writeId })), 'APPROVAL_INVALID',
    'not approved yet');
  await approvals.approve(await member('acme-owner'), writeId);
  const elevated = await sessions.elevate(sup, session.id, { reason: 'reset the Gate camera stream', approvalRequestId: writeId });
  assert.equal(elevated.writeAllowed, true);
  assert.equal(await status(writeId), 'used');
  assert.equal(await status(asked.pending.approvalRequestId), 'used', 'the read approval was spent at the start');
  await sessions.end(sup, session.id);
});

test('deny, expiry, and break-glass needs its own check', async () => {
  const viewAs = { orgId: world.ids.orgs.acme, mode: 'impersonate', targetUserId: world.ids.users['acme-viewer'],
    reason: 'customer says the Gate camera is missing' };
  const { pending } = await sessions.start(await staff('super'), viewAs);
  const denied = await approvals.deny(await member('acme-admin'), pending.approvalRequestId, { note: 'not today' });
  assert.equal(denied.status, 'denied');
  assert.equal(await code(sessions.start(await staff('super'), { ...viewAs, approvalRequestId: pending.approvalRequestId })),
    'APPROVAL_INVALID');
  assert.equal(await code(approvals.approve(await member('acme-owner'), 'not-a-uuid')), 'NOT_FOUND');

  const late = await sessions.start(await staff('padmin'), enter('acme'));
  const sys = { sys: t.systemFor('src/platform/approvals.js') };
  assert.equal(await expireApprovals(sys, NOW + HOUR), 0, 'pending lasts a day');
  assert.ok(await expireApprovals(sys, NOW + 25 * HOUR) >= 1);
  assert.equal(await status(late.pending.approvalRequestId), 'expired');

  assert.equal(await code(sessions.start(await staff('super'), enter('acme', { breakGlass: true }))), 'PERMISSION_DENIED',
    'no break-glass check wired');
  assert.equal(await code(sessions.start(await staff('super'), enter('moreyeahs', { breakGlass: true }))), 'VALIDATION',
    'not needed where no approval is required');
});
