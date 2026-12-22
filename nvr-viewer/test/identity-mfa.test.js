// T2.5 TOTP (spec §10.3, §10.4): setup, confirm, sign-in with the second factor (and its replay guard),
// recovery codes, the challenge's limits, removal, and the mfa_setup path for an org that requires 2FA.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openIdentityApp, PASSWORD } from './helpers/identity-app.js';
import { seedOrg, seedMembership, ownerRole } from './helpers/db-seed.js';
import { totpCodeAt, matchTotp, recoveryCodeHash, newRecoveryCodes, timeStep } from '../src/identity/totp.js';

const T0 = Date.parse('2026-12-22T10:00:00Z');
let clock = T0;
let w;
before(async () => { w = await openIdentityApp({ now: () => clock }); });
after(() => w.close());

const signIn = (c, email) => c.call('POST', '/api/auth/sign-in', { email, password: PASSWORD });
const secretOf = (uri) => new URL(uri).searchParams.get('secret');

/** A user with TOTP set up through the routes; returns the secret and the recovery codes. */
async function withTotp(email) {
  clock = T0;
  await w.addUser(email);
  const c = w.client();
  assert.deepEqual((await signIn(c, email)).body.data, { next: 'done' });
  const start = await c.call('POST', '/api/me/mfa/totp', {});
  assert.equal(start.status, 200);
  const secret = start.body.data.secret;
  assert.equal(secretOf(start.body.data.uri), secret);
  assert.match(start.body.data.uri, /^otpauth:\/\/totp\/NVR%20Viewer:/);
  const confirm = await c.call('POST', '/api/me/mfa/totp/confirm', { code: totpCodeAt(secret, clock) });
  assert.equal(confirm.status, 200);
  return { c, secret, recoveryCodes: confirm.body.data.recoveryCodes };
}

test('helpers: a code matches its own step and the ones either side, not further; recovery codes normalise', () => {
  const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  const code = totpCodeAt(secret, T0);
  assert.equal(matchTotp(secret, code, T0), timeStep(T0));
  assert.equal(matchTotp(secret, code, T0 + 30e3), timeStep(T0));
  assert.equal(matchTotp(secret, code, T0 + 90e3), null);
  assert.equal(matchTotp(secret, 'abcdef', T0), null);
  const codes = newRecoveryCodes();
  assert.equal(codes.length, 10);
  assert.equal(new Set(codes).size, 10);
  assert.match(codes[0], /^[a-z2-7]{5}-[a-z2-7]{5}$/);
  assert.deepEqual(recoveryCodeHash(codes[0].toUpperCase().replace('-', ' ')), recoveryCodeHash(codes[0]));
  assert.equal(recoveryCodeHash('short'), null);
});

test('setup stores the secret encrypted, and only a confirmed TOTP counts', async () => {
  const { secret, recoveryCodes } = await withTotp('tia@example.com');
  assert.equal(recoveryCodes.length, 10);
  const row = (await w.t.admin.query(`select t.secret_ciphertext, t.confirmed_at from app.totp_credentials t
    join app.users u on u.id = t.user_id where u.email = 'tia@example.com'`)).rows[0];
  assert.ok(row.confirmed_at);
  assert.ok(!Buffer.from(row.secret_ciphertext).toString('latin1').includes(secret), 'never stored in the clear');
  const stored = (await w.t.admin.query("select count(*)::int n from app.recovery_codes r join app.users u on u.id = r.user_id where u.email = 'tia@example.com'")).rows[0].n;
  assert.equal(stored, 10);
});

test('sign-in with TOTP: the password gives a challenge; the code gives the session; the same code twice is refused', async () => {
  const { secret } = await withTotp('tom@example.com');
  clock = T0 + 5 * 60e3;
  const c = w.client();
  const first = await signIn(c, 'tom@example.com');
  assert.deepEqual(first.body.data, { next: 'mfa', methods: ['totp', 'recovery'] });
  assert.ok(c.jar.has('nvr_mfa'));
  assert.equal(c.jar.has('nvr_sid'), false, 'no session yet');
  assert.equal((await c.call('GET', '/api/me')).status, 401);
  const code = totpCodeAt(secret, clock);
  const done = await c.call('POST', '/api/auth/mfa', { code });
  assert.deepEqual(done.body.data, { next: 'done' });
  assert.equal(c.jar.has('nvr_mfa'), false, 'the challenge cookie is cleared');
  assert.equal((await c.call('GET', '/api/me')).status, 200);

  const again = w.client();
  await signIn(again, 'tom@example.com');
  const replay = await again.call('POST', '/api/auth/mfa', { code });
  assert.deepEqual([replay.status, replay.body.code], [401, 'INVALID_CODE'], 'the same time step is accepted once');
  clock += 30e3;
  assert.equal((await again.call('POST', '/api/auth/mfa', { code: totpCodeAt(secret, clock) })).status, 200);
});

test('a recovery code works once', async () => {
  const { recoveryCodes } = await withTotp('rae@example.com');
  clock = T0 + 10 * 60e3;
  const c = w.client();
  await signIn(c, 'rae@example.com');
  assert.equal((await c.call('POST', '/api/auth/mfa', { recoveryCode: recoveryCodes[0].toUpperCase() })).status, 200);
  const d = w.client();
  await signIn(d, 'rae@example.com');
  const reused = await d.call('POST', '/api/auth/mfa', { recoveryCode: recoveryCodes[0] });
  assert.deepEqual([reused.status, reused.body.code], [401, 'INVALID_RECOVERY_CODE'], 'a recovery code says so, for the page\'s own message');
  assert.match(reused.body.error, /recovery code/);
});

test('a challenge takes 5 codes, then is dead; it also dies after 5 minutes', async () => {
  const { secret } = await withTotp('max@example.com');
  clock = T0 + 20 * 60e3;
  const c = w.client();
  await signIn(c, 'max@example.com');
  const codes = [];
  for (let i = 0; i < 5; i += 1) codes.push((await c.call('POST', '/api/auth/mfa', { code: '000000' })).body.code);
  assert.deepEqual(codes, ['INVALID_CODE', 'INVALID_CODE', 'INVALID_CODE', 'INVALID_CODE', 'MFA_EXPIRED']);
  const late = w.client();
  await late.call('POST', '/api/auth/sign-in', { email: 'max@example.com', password: PASSWORD });
  clock += 5 * 60e3 + 1;
  const expired = await late.call('POST', '/api/auth/mfa', { code: totpCodeAt(secret, clock) });
  assert.deepEqual([expired.status, expired.body.code], [401, 'MFA_EXPIRED']);
  assert.equal((await w.client().call('POST', '/api/auth/mfa', { code: '123456' })).body.code, 'MFA_EXPIRED', 'no cookie at all');
});

test('removing TOTP and new recovery codes need a fresh sign-in (step-up)', async () => {
  const { c } = await withTotp('sue@example.com');
  clock = T0 + 11 * 60e3;
  assert.equal((await c.call('DELETE', '/api/me/mfa/totp')).body.code, 'STEP_UP_REQUIRED');
  assert.equal((await c.call('POST', '/api/me/recovery-codes', {})).body.code, 'STEP_UP_REQUIRED');
  assert.equal((await c.call('POST', '/api/me/mfa/totp', {})).body.code, 'STEP_UP_REQUIRED');
  clock = T0 + 60e3;
  const fresh = await c.call('POST', '/api/me/recovery-codes', {});
  assert.equal(fresh.body.data?.recoveryCodes.length, 10, JSON.stringify(fresh.body));
  assert.equal((await c.call('POST', '/api/me/mfa/totp', {})).body.code, 'ALREADY_SET_UP');
  assert.deepEqual((await c.call('DELETE', '/api/me/mfa/totp')).body.data, { removed: true });
  assert.deepEqual((await c.call('GET', '/api/me')).body.data.user.mfa, { totp: false, passkeys: 0 });
});

test('an org that requires 2FA: a limited session that may only set up TOTP, which then becomes a full one', async () => {
  clock = T0;
  const uma = await w.addUser('uma@example.com');
  const org = await seedOrg(w.t.admin, { slug: 'strict-co' });
  await seedMembership(w.t.admin, org, uma, await ownerRole(w.t.admin));
  await w.t.admin.query(`update app.orgs set security = '{"require2fa": true}' where id = $1`, [org]);
  const c = w.client();
  assert.deepEqual((await signIn(c, 'uma@example.com')).body.data, { next: 'mfa_setup' });
  assert.equal((await c.call('GET', '/api/me')).status, 401, 'nothing else yet');
  assert.equal((await c.call('GET', '/api/probe/signed-in')).body.code, 'UNAUTHENTICATED');
  assert.equal((await c.call('DELETE', '/api/me/mfa/totp')).body.code, 'UNAUTHENTICATED');
  const limitedToken = c.jar.get('nvr_sid');
  const start = await c.call('POST', '/api/me/mfa/totp', {});
  const confirm = await c.call('POST', '/api/me/mfa/totp/confirm', { code: totpCodeAt(start.body.data.secret, clock) });
  assert.equal(confirm.body.data.recoveryCodes.length, 10);
  assert.notEqual(c.jar.get('nvr_sid'), limitedToken, 'the session id rotates');
  const me = await c.call('GET', '/api/me');
  assert.equal(me.status, 200);
  assert.deepEqual(me.body.data.user.mfa, { totp: true, passkeys: 0 });
  assert.equal((await c.call('GET', '/api/me', undefined, { Cookie: `nvr_sid=${limitedToken}` })).status, 401);
  assert.equal((await c.call('DELETE', '/api/me/mfa/totp')).body.code, 'MFA_REQUIRED', 'the org keeps it on');
});

test('a wrong code at confirm keeps TOTP off', async () => {
  clock = T0;
  await w.addUser('val@example.com');
  const c = w.client();
  await signIn(c, 'val@example.com');
  await c.call('POST', '/api/me/mfa/totp', {});
  const bad = await c.call('POST', '/api/me/mfa/totp/confirm', { code: '000000' });
  assert.deepEqual([bad.status, bad.body.code], [401, 'INVALID_CODE']);
  assert.equal((await c.call('GET', '/api/me')).body.data.user.mfa.totp, false);
});

test('amr names the first step as it was: a provider sign-in finished with TOTP is oidc + otp', async () => {
  const { secret } = await withTotp('ola@example.com');
  clock = T0 + 15 * 60e3;
  const c = w.client();
  await signIn(c, 'ola@example.com');
  // The challenge as the OIDC callback makes it (src/identity/oidc/oidc.js): its first step recorded.
  await w.t.admin.query("update app.auth_challenges set challenge = 'oidc' where kind = 'mfa_pending' and used_at is null");
  assert.equal((await c.call('POST', '/api/auth/mfa', { code: totpCodeAt(secret, clock) })).status, 200);
  const { rows } = await w.t.admin.query(`select s.amr from app.sessions s join app.users u on u.id = s.user_id
    where u.email = 'ola@example.com' order by s.created_at desc limit 1`);
  assert.deepEqual(rows[0].amr, ['oidc', 'otp']);
});
