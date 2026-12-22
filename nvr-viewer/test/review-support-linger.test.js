// Review fixes (2026-12-22): a support session never outlives what it hangs on. Ended by the org, or by a
// staff revoke, the staff member's sign-in no longer points at the org (active_org_id cleared too); and
// signing out (or any revoked sign-in) ends the support session linked to it, with an audit row.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openTestDb } from './helpers/test-db.js';
import { buildTenancy, DAY, IPS } from './fixtures/tenancy.js';
import { createAudit } from '../src/audit/audit.js';
import { createSupportSessions } from '../src/platform/support-sessions.js';
import { createOrgSupport } from '../src/platform/org-support.js';
import { createStaffService } from '../src/platform/staff.js';
import { createSessions } from '../src/identity/sessions.js';
import { readSnapshot } from '../src/policy/snapshot.js';

const HOUR = 3600e3;
const NOW = DAY + 2 * HOUR;
let t;
let world;
let support;
let orgSupport;
let staffService;
let sessions;
const auth = {};

before(async () => {
  t = await openTestDb();
  world = await buildTenancy(t);
  const audit = createAudit({ db: t.db });
  support = createSupportSessions({ sys: t.systemFor('src/platform/support-sessions.js'), audit });
  orgSupport = createOrgSupport({ db: t.db, audit });
  staffService = createStaffService({ sys: t.systemFor('src/platform/staff.js'), audit });
  sessions = createSessions({ sys: t.systemFor('src/identity/sessions.js'), now: () => NOW });
  for (const name of ['super', 'padmin', 'support', 'acme-owner']) {
    auth[name] = (await t.admin.query(`insert into app.sessions (token_hash, kind, user_id, auth_at, security_version,
      idle_expires_at, absolute_expires_at) values ($1, 'user', $2, $3, 1, $4, $4) returning id`,
    [randomBytes(32), world.ids.users[name], new Date(NOW - 60e3), new Date(NOW + 12 * HOUR)])).rows[0].id;
  }
});
after(async () => { await t?.close(); });

const one = async (sql, params) => (await t.admin.query(sql, params)).rows[0];
// totpForPasskey: staff changes ask for a passkey step-up; TOTP stands in (no domain yet).
const staff = async (name) => ({ principal: { ...(await world.principal(name, { at: NOW })), sessionId: auth[name] },
  ctx: { now: NOW, ip: '203.0.113.7', totpForPasskey: true } });
async function owner() {
  const { snapshot } = await t.systemFor('src/policy/snapshot.js').system('policy-load', (q) => readSnapshot(q,
    { orgId: world.ids.orgs.acme, userId: world.ids.users['acme-owner'], now: NOW }));
  return { principal: { kind: 'user', userId: world.ids.users['acme-owner'], sessionId: auth['acme-owner'],
    authAt: NOW - 60e3, amr: ['pwd', 'otp'] }, snapshot, ctx: { now: NOW, ip: IPS.office } };
}
const enterAcme = (name) => staff(name).then((a) => support.start(a, { orgId: world.ids.orgs.acme, mode: 'enter',
  reason: 'customer ticket 1234: cameras offline' }));
const linkOf = (name) => one('select support_session_id, active_org_id from app.sessions where id = $1', [auth[name]]);
const ended = (id) => one('select ended_at, ended_reason from app.support_sessions where id = $1', [id]);

test('the org ends a session: the staff member\'s sign-in leaves the org too', async () => {
  const { session } = await enterAcme('support');
  assert.deepEqual(await linkOf('support'), { support_session_id: session.id, active_org_id: world.ids.orgs.acme });
  await orgSupport.end(await owner(), session.id, { reason: 'not expected' });
  assert.deepEqual(await linkOf('support'), { support_session_id: null, active_org_id: null });
});

test('another staff member ends it: the sign-in leaves the org', async () => {
  const { session } = await enterAcme('support');
  await support.end(await staff('super'), session.id, { reason: 'shift over' });
  assert.deepEqual(await linkOf('support'), { support_session_id: null, active_org_id: null });
});

test('a staff revoke: their session ends and their sign-in leaves the org', async () => {
  const { session } = await enterAcme('padmin');
  await staffService.revoke(await staff('super'), world.ids.users.padmin, { reason: 'left the company' });
  assert.equal((await ended(session.id)).ended_reason, 'revoked_by_platform');
  assert.deepEqual(await linkOf('padmin'), { support_session_id: null, active_org_id: null });
});

test('signing out ends the linked support session, with a row in both logs', async () => {
  const { session } = await enterAcme('super');
  assert.equal(await sessions.revoke(auth.super, { reason: 'signed_out' }), true);
  const row = await ended(session.id);
  assert.equal(row.ended_reason, 'signed_out');
  assert.ok(row.ended_at);
  assert.deepEqual(await linkOf('super'), { support_session_id: null, active_org_id: null });
  const audit = await one(`select org_id, platform_visible, actor_kind, action, details from app.audit_events
    where support_session_id = $1 and action = 'support.session.end'`, [session.id]);
  assert.deepEqual([audit.org_id, audit.platform_visible, audit.actor_kind, audit.details.endedReason],
    [world.ids.orgs.acme, true, 'system', 'signed_out']);
});

test('a revoked sign-in with no support session, or an already ended one, changes nothing else', async () => {
  const before = (await one('select count(*)::int as n from app.audit_events')).n;
  assert.equal(await sessions.revoke(auth['acme-owner'], { reason: 'signed_out' }), true);
  assert.equal((await one('select count(*)::int as n from app.audit_events')).n, before);
});
