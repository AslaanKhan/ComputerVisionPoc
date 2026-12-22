// Security review (finding 1): platform staff must use a second factor. Sign-in gives a staff member
// without one only the limited setup session; TOTP stays on for staff; a password-only session holds no
// platform permission (the backstop in platformCan); staff can only be granted to someone with a factor.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openIdentityApp, PASSWORD } from './helpers/identity-app.js';
import { platformCan, hasSecondFactor } from '../src/policy/platform.js';
import { supportSessionFor } from '../src/policy/rights.js';
import { staffUser, support, snapshot, ctx } from './helpers/policy-fixture.js';
import { totpCodeAt } from '../src/identity/totp.js';
import { openTestDb } from './helpers/test-db.js';
import { buildTenancy } from './fixtures/tenancy.js';
import { createStaffService } from '../src/platform/staff.js';

const T0 = Date.parse('2026-12-22T10:00:00Z');
let clock = T0;
let w;
before(async () => { w = await openIdentityApp({ now: () => clock }); });
after(() => w.close());

test('hasSecondFactor: otp, webauthn or a recovery code; never a password or a provider alone', () => {
  assert.equal(hasSecondFactor(['pwd']), false);
  assert.equal(hasSecondFactor(['oidc']), false);
  assert.equal(hasSecondFactor(undefined), false);
  for (const m of ['otp', 'webauthn', 'recovery']) assert.equal(hasSecondFactor(['pwd', m]), true, m);
});

test('platformCan: a password-only session holds no platform permission, whatever the role', () => {
  const pwdOnly = staffUser('super_admin', { amr: ['pwd'] });
  const read = platformCan(pwdOnly, 'platform.orgs.read', ctx());
  assert.deepEqual([read.allow, read.code, read.method], [false, 'STEP_UP_REQUIRED', 'totp']);
  assert.equal(platformCan(staffUser('super_admin', { amr: ['pwd', 'otp'] }), 'platform.orgs.read', ctx()).allow, true);
  assert.equal(platformCan(staffUser('super_admin', { amr: ['webauthn'] }), 'platform.orgs.read', ctx()).allow, true);
  const kill = platformCan(pwdOnly, 'platform.killSwitch', ctx({ totpForPasskey: false }));
  assert.deepEqual([kill.allow, kill.method], [false, 'passkey'], 'a passkey-only action still names the passkey');
});

test('a support session gives nothing to a staff session without a second factor', () => {
  const snap = snapshot();
  assert.ok(supportSessionFor(staffUser('support', { amr: ['pwd', 'otp'], support: support('enter') }), ctx(), snap));
  assert.equal(supportSessionFor(staffUser('support', { amr: ['pwd'], support: support('enter') }), ctx(), snap), null);
});

test('sign-in: staff without a second factor get only the setup session; with TOTP they are asked for the code', async () => {
  clock = T0;
  await w.addUser('nia@example.com', { staff: 'support', totp: false });
  const c = w.client();
  assert.deepEqual((await c.call('POST', '/api/auth/sign-in', { email: 'nia@example.com', password: PASSWORD })).body.data, { next: 'mfa_setup' });
  assert.equal((await c.call('GET', '/api/me')).status, 401, 'nothing else yet');
  const start = await c.call('POST', '/api/me/mfa/totp', {});
  assert.equal(start.status, 200);
  assert.equal((await c.call('POST', '/api/me/mfa/totp/confirm', { code: totpCodeAt(start.body.data.secret, clock) })).status, 200);
  assert.equal((await c.call('GET', '/api/me')).status, 200);
  clock = T0 + 60e3;
  const removed = await c.call('DELETE', '/api/me/mfa/totp');
  assert.deepEqual([removed.status, removed.body.code], [409, 'MFA_REQUIRED'], 'staff keep TOTP on');
  const again = await w.client().call('POST', '/api/auth/sign-in', { email: 'nia@example.com', password: PASSWORD });
  assert.equal(again.body.data.next, 'mfa');
});

test('a revoked staff record no longer forces 2FA', async () => {
  clock = T0;
  const id = await w.addUser('ola@example.com', { staff: 'support', totp: false });
  await w.t.admin.query('update app.platform_staff set revoked_at = now() where user_id = $1', [id]);
  const res = await w.client().call('POST', '/api/auth/sign-in', { email: 'ola@example.com', password: PASSWORD });
  assert.deepEqual(res.body.data, { next: 'done' });
});

test('staff grant and update: refused for someone without TOTP or a passkey', async () => {
  const t = await openTestDb();
  try {
    const world = await buildTenancy(t);
    const service = createStaffService({ sys: t.systemFor('src/platform/staff.js'), audit: { write: () => {} } });
    const actor = { principal: await world.principal('super', { at: T0 }), ctx: { now: T0, ip: '203.0.113.7', totpForPasskey: true } };
    const code = (p) => p.then(() => 'OK', (err) => err.code ?? err.message);
    const input = { email: 'acme-owner@x.test', roleKey: 'support', orgScope: 'all' };
    const refused = await service.grant(actor, input).catch((err) => err);
    assert.equal(refused.code, 'SECOND_FACTOR_REQUIRED');
    assert.match(refused.message, /two-step sign-in/);
    assert.equal((await t.admin.query('select count(*)::int as n from app.platform_staff where user_id = $1',
      [world.ids.users['acme-owner']])).rows[0].n, 0);
    await t.admin.query(`insert into app.totp_credentials (user_id, secret_ciphertext, confirmed_at) values ($1, '\\x00', now())`,
      [world.ids.users['acme-owner']]);
    assert.equal(await code(service.grant(actor, input)), 'OK');
    // padmin is staff from the fixture, without a factor: no change to their record until they have one.
    assert.equal(await code(service.update(actor, world.ids.users.padmin, { note: 'x' })), 'SECOND_FACTOR_REQUIRED');
    await t.admin.query(`insert into app.webauthn_credentials (user_id, credential_id, public_key, device_type, backed_up)
      values ($1, 'cred-padmin', '\\x00', 'multiDevice', true)`, [world.ids.users.padmin]);
    assert.equal(await code(service.update(actor, world.ids.users.padmin, { note: 'x' })), 'OK');
  } finally {
    await t.close();
  }
});
