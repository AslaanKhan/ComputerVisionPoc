// T5.6: break-glass on the real schema, with the tenancy world.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openTestDb } from './helpers/test-db.js';
import { applyPendingPlatMigration } from './helpers/pending-plat-migration.js';
import { buildTenancy, DAY } from './fixtures/tenancy.js';
import { createSupportSessions } from '../src/platform/support-sessions.js';
import { createSupportGate } from '../src/platform/approvals.js';
import { breakGlassBanner, createBreakGlassCheck } from '../src/platform/break-glass.js';

const HOUR = 3600e3;
const NOW = DAY + 2 * HOUR;
let t;
let world;
let sessions;
const audit = [];
const mail = [];
const auth = {};

before(async () => {
  t = await openTestDb();
  await applyPendingPlatMigration(t);
  world = await buildTenancy(t);
  const { acme, secureco } = world.ids.orgs;
  const sup = world.ids.users.super;
  for (const org of [secureco, acme]) {
    await t.admin.query(`insert into app.org_feature_overrides (org_id, feature_key, enabled, reason, set_by)
      values ($1, 'support.approvalRequired', true, 'enterprise trial', $2)`, [org, sup]);
  }
  await t.admin.query(`update app.orgs set security = security || '{"supportApprovalRequired": true}' where id = $1`, [acme]);
  // A second Super Admin, to be told.
  await t.admin.query(`insert into app.platform_staff (user_id, platform_role_id, org_scope, granted_by)
    select $1, id, 'all', $2 from app.roles where key = 'super_admin' and org_id is null`, [world.ids.users['my-admin'], sup]);
  const sinks = { audit: { write: (e) => { audit.push(e); } }, notify: { enqueue: async (_q, n) => { mail.push(n); } } };
  sessions = createSupportSessions({ sys: t.systemFor('src/platform/support-sessions.js'), ...sinks,
    gate: createSupportGate({ ...sinks, breakGlass: createBreakGlassCheck(sinks) }) });
  for (const name of ['super', 'padmin']) {
    auth[name] = (await t.admin.query(`insert into app.sessions (token_hash, kind, user_id, auth_at, security_version,
      idle_expires_at, absolute_expires_at) values ($1, 'user', $2, $3, 1, $4, $4) returning id`,
    [randomBytes(32), world.ids.users[name], new Date(NOW - 60e3), new Date(NOW + 12 * HOUR)])).rows[0].id;
  }
});
after(async () => { await t?.close(); });

const staff = async (name, { totp = true } = {}) => ({
  principal: { ...(await world.principal(name, { at: NOW })), sessionId: auth[name] },
  ctx: { now: NOW, ip: '203.0.113.7', totpForPasskey: totp } });
const code = async (promise) => promise.then(() => 'OK', (err) => err.code ?? err.message);
const REASON = 'Recorder A1 is recording over evidence, owner unreachable by phone';
const glass = (extra = {}) => ({ orgId: world.ids.orgs.acme, mode: 'enter', reason: REASON, breakGlass: true, ...extra });
const banner = (orgKey) => t.systemFor('src/platform/break-glass.js').system('platform-console',
  (q) => breakGlassBanner(q, world.ids.orgs[orgKey], NOW + 60e3));

test('break-glass: refusals first (step-up, role, reason, length); nothing written', async () => {
  const cases = [
    ['a passkey step-up (TOTP flag off)', await staff('super', { totp: false }), glass(), 'STEP_UP_REQUIRED'],
    ['a Platform Admin', await staff('padmin'), glass(), 'PERMISSION_DENIED'],
    ['a short reason', await staff('super'), glass({ reason: 'urgent, owner unreachable' }), 'VALIDATION'],
    ['over 60 minutes', await staff('super'), glass({ minutes: 61 }), 'VALIDATION'],
  ];
  for (const [name, who, input, want] of cases) assert.equal(await code(sessions.start(who, input)), want, name);
  assert.equal(mail.length, 0);
  assert.equal(await banner('acme'), null);
});

test('break-glass: a session without approval, everyone told, the org\'s red banner', async () => {
  const { session } = await sessions.start(await staff('super'), glass({ minutes: 45 }));
  assert.deepEqual([session.breakGlass, session.approvalRequestId, Date.parse(session.expiresAt)], [true, null, NOW + 45 * 60e3]);
  assert.deepEqual(mail.map((m) => m.to).sort(), ['acme-owner@x.test', 'my-admin@x.test']);
  assert.deepEqual(mail[0].params, { staffName: 'super', reason: REASON, when: new Date(NOW).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' });
  assert.ok(audit.some((e) => e.action === 'support.breakglass' && e.orgId === world.ids.orgs.acme && e.platformVisible));
  const shown = await banner('acme');
  assert.deepEqual([shown.at, shown.staffName, shown.endedAt], [new Date(NOW).toISOString(), 'super', null]);
  assert.equal(await banner('moreyeahs'), null);
  const after31 = await t.systemFor('src/platform/break-glass.js').system('platform-console',
    (q) => breakGlassBanner(q, world.ids.orgs.acme, NOW + 31 * 24 * HOUR));
  assert.equal(after31, null, 'the banner shows for 30 days');
});
