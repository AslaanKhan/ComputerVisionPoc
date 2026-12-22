// T5.2 + T5.3: support sessions (enter, view as) on the real schema, with the tenancy world's staff.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openTestDb } from './helpers/test-db.js';
import { applyPendingPlatMigration } from './helpers/pending-plat-migration.js';
import { buildTenancy, DAY } from './fixtures/tenancy.js';
import { createSupportSessions, readSupport } from '../src/platform/support-sessions.js';
import { hashToken } from '../src/identity/sessions.js';
import { snapshotUserOf } from '../src/policy/rights.js';

const HOUR = 3600e3;
/** After the fixture's own support sessions (DAY + 1 h) have expired. */
const NOW = DAY + 2 * HOUR;
let t;
let world;
let service;
const audit = [];
const auth = {};

before(async () => {
  t = await openTestDb();
  await applyPendingPlatMigration(t);
  world = await buildTenancy(t);
  service = createSupportSessions({ sys: t.systemFor('src/platform/support-sessions.js'),
    audit: { write: (e) => { audit.push(e); } } });
  for (const name of ['super', 'padmin', 'support', 'billing']) {
    auth[name] = (await one(`insert into app.sessions (token_hash, kind, user_id, auth_at, security_version,
      idle_expires_at, absolute_expires_at) values ($1, 'user', $2, $3, 1, $4, $4) returning id`,
    [randomBytes(32), world.ids.users[name], new Date(NOW - 60e3), new Date(NOW + 12 * HOUR)])).id;
  }
});
after(async () => { await t?.close(); });

async function one(sql, params) { return (await t.admin.query(sql, params)).rows[0]; }
const actor = async (name, { stale = false, support } = {}) => ({
  principal: { ...(await world.principal(name, { at: NOW, auth: stale ? 'stale' : undefined })), sessionId: auth[name], support },
  ctx: { now: NOW, ip: '203.0.113.7' } });
const code = async (promise) => promise.then(() => 'OK', (err) => err.code ?? err.message);
const orgs = () => world.ids.orgs;
const users = () => world.ids.users;
const enter = (extra = {}) => ({ orgId: orgs().acme, mode: 'enter', reason: 'customer ticket 1234: cameras offline', ...extra });
const linkOf = (name) => one('select token_hash, support_session_id, active_org_id from app.sessions where id = $1', [auth[name]]);

test('enter: read-only by default, linked to the auth session with a new token, in scope only', async () => {
  const { session, token } = await service.start(await actor('support'), enter({ ticketRef: 'T-1234' }));
  assert.deepEqual([session.mode, session.writeAllowed, session.orgId, session.ticketRef], ['enter', false, orgs().acme, 'T-1234']);
  assert.equal(Date.parse(session.expiresAt), NOW + 60 * 60e3, 'an hour by default');
  const link = await linkOf('support');
  assert.deepEqual([Buffer.from(link.token_hash).equals(hashToken(token)), link.support_session_id, link.active_org_id],
    [true, session.id, orgs().acme]);
  const support = await t.systemFor('src/platform/support-sessions.js').system('platform-console',
    (q) => readSupport(q, session.id, NOW));
  assert.deepEqual([support.mode, support.orgId, support.writeAllowed, support.expiresAt], ['enter', orgs().acme, false, NOW + HOUR]);
  assert.ok(audit.some((e) => e.action === 'support.session.start' && e.supportSessionId === session.id
    && e.orgId === orgs().acme && e.platformVisible));
  const inSession = await actor('support', { support });
  assert.equal(snapshotUserOf(inSession.principal), users().support, 'entering: the staff member\'s own snapshot');

  const cases = [
    ['already in a session', inSession, enter(), 'SUPPORT_SESSION_ACTIVE'],
    ['an org outside the scope', await actor('support'), enter({ orgId: orgs().moreyeahs }), 'NOT_FOUND'],
    ['not staff', await actor('acme-owner'), enter(), 'PERMISSION_DENIED'],
    ['too long', await actor('support'), enter({ minutes: 241 }), 'VALIDATION'],
    ['a short reason', await actor('support'), enter({ reason: 'help' }), 'VALIDATION'],
    ['a target for enter', await actor('support'), enter({ targetUserId: users()['acme-viewer'] }), 'VALIDATION'],
    ['write at start without step-up', await actor('support', { stale: true }), enter({ write: true }), 'STEP_UP_REQUIRED'],
    ['write at start, read-only role', await actor('billing'), enter({ write: true }), 'PERMISSION_DENIED'],
  ];
  for (const [name, who, input, want] of cases) assert.equal(await code(service.start(who, input)), want, name);
});

test('a revoked auth session starts nothing', async () => {
  await t.admin.query(`update app.sessions set revoked_at = $2 where id = $1`, [auth.padmin, new Date(NOW - 1000)]);
  const count = async () => (await one('select count(*)::int as n from app.support_sessions where staff_user_id = $1', [users().padmin])).n;
  const before = await count();
  assert.equal(await code(service.start(await actor('padmin'), enter())), 'SESSION_ENDED');
  assert.equal(await count(), before, 'rolled back');
  await t.admin.query('update app.sessions set revoked_at = null where id = $1', [auth.padmin]);
});

test('elevate: own live session, the write permission of its mode, with step-up', async () => {
  const live = (await service.list(await actor('support'), { live: true })).items.find((s) => s.staffUserId === users().support);
  const support = { id: live.id, orgId: live.orgId, mode: 'enter', writeAllowed: false, expiresAt: Date.parse(live.expiresAt) };
  const reason = { reason: 'fixing the recorder name' };
  assert.equal(await code(service.elevate(await actor('support', { stale: true, support }), live.id, reason)), 'STEP_UP_REQUIRED');
  assert.equal(await code(service.elevate(await actor('super'), live.id, reason)), 'NOT_FOUND', 'someone else\'s');
  const up = await service.elevate(await actor('support', { support }), live.id, reason);
  assert.equal(up.writeAllowed, true);
  assert.ok(audit.some((e) => e.action === 'support.session.elevate' && e.resourceId === live.id));

  const ro = await service.start(await actor('billing'), enter());
  assert.equal(await code(service.elevate(await actor('billing'), ro.session.id, reason)), 'PERMISSION_DENIED',
    'billing enters read-only only');
  const withWrite = await service.start(await actor('padmin'), enter({ write: true }));
  assert.equal(withWrite.session.writeAllowed, true, 'write at start with step-up');
});

test('view as: an active member who is not staff; the target\'s snapshot; impersonate.write is Super Admin only', async () => {
  const viewAs = (target, extra = {}) => ({ orgId: orgs().acme, mode: 'impersonate', targetUserId: users()[target],
    reason: 'customer says the Gate camera is missing', ...extra });
  const cases = [
    ['a non-member', 'super', viewAs('beta-viewer'), 'NOT_FOUND'],
    ['staff', 'super', { ...viewAs('super'), orgId: orgs().platform }, 'TARGET_IS_STAFF'],
    ['no target', 'super', { ...viewAs('acme-viewer'), targetUserId: undefined }, 'VALIDATION'],
    ['too long', 'super', viewAs('acme-viewer', { minutes: 121 }), 'VALIDATION'],
    ['stale sign-in', 'super-stale', viewAs('acme-viewer'), 'STEP_UP_REQUIRED'],
    ['billing cannot', 'billing', viewAs('acme-viewer'), 'PERMISSION_DENIED'],
  ];
  for (const [name, who, input, want] of cases) {
    const a = who === 'super-stale' ? await actor('super', { stale: true }) : await actor(who);
    assert.equal(await code(service.start(a, input)), want, name);
  }
  const { session } = await service.start(await actor('super'), viewAs('acme-viewer'));
  assert.deepEqual([session.mode, session.targetUserId, Date.parse(session.expiresAt)],
    ['impersonate', users()['acme-viewer'], NOW + 30 * 60e3]);
  const support = { id: session.id, orgId: orgs().acme, mode: 'impersonate', targetUserId: users()['acme-viewer'],
    writeAllowed: false, expiresAt: Date.parse(session.expiresAt) };
  assert.equal(snapshotUserOf((await actor('super', { support })).principal), users()['acme-viewer']);
  const up = await service.elevate(await actor('super', { support }), session.id, { reason: 'reset the view for them' });
  assert.equal(up.writeAllowed, true);

  assert.equal(await code(service.start(await actor('padmin'), { ...viewAs('acme-operator'), minutes: 5 })),
    'SUPPORT_SESSION_ACTIVE', 'the auth session is already in a live support session');
});

test('end: own (new token), by platform with orgs.manage, expiry job; list in scope', async () => {
  const mine = (await service.list(await actor('super'), { live: true })).items.find((s) => s.staffUserId === users().super);
  const { session, token } = await service.end(await actor('super'), mine.id, { reason: 'done' });
  assert.equal(session.endedReason, 'ended');
  const link = await linkOf('super');
  assert.deepEqual([Buffer.from(link.token_hash).equals(hashToken(token)), link.support_session_id], [true, null]);
  assert.equal(await code(service.end(await actor('super'), mine.id)), 'NOT_FOUND', 'already ended');

  const theirs = (await service.list(await actor('super'), { live: true })).items.find((s) => s.staffUserId === users().support);
  assert.equal(await code(service.end(await actor('billing'), theirs.id)), 'PERMISSION_DENIED');
  const revoked = await service.end(await actor('padmin'), theirs.id, { reason: 'shift over' });
  assert.deepEqual([revoked.session.endedReason, revoked.token], ['revoked_by_platform', null]);
  assert.equal((await linkOf('support')).support_session_id, null);

  const supportView = await service.list(await actor('support'));
  assert.ok(supportView.items.length > 0 && supportView.items.every((s) => s.orgId === orgs().acme));
  const stillLive = (await service.list(await actor('super'), { live: true })).items.length;
  assert.ok(stillLive > 0);
  const unended = (await one('select count(*)::int as n from app.support_sessions where ended_at is null')).n;
  assert.equal(unended, stillLive + 10, 'the live ones, and the fixture\'s ten that expired without the job');
  assert.equal(await service.expireDue(NOW + 5 * HOUR), unended);
  assert.equal((await service.list(await actor('super'), { live: true })).items.length, 0);
  assert.equal((await one(`select count(*)::int as n from app.sessions where support_session_id is not null`)).n, 0);
  assert.ok(audit.some((e) => e.actorKind === 'system' && e.details.endedReason === 'expired'));
});
