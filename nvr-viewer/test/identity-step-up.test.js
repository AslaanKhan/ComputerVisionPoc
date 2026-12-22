// T2.7 step-up (spec §10.6, §11.5): a stale sign-in gets 401 STEP_UP_REQUIRED on a sensitive permission;
// POST /api/auth/step-up makes it fresh. Passkey-only actions take a TOTP step-up while
// NVR_APP_PASSKEY_REQUIRED_STEPUP is off (totpForPasskey), and ask for a passkey once it is on.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { openIdentityApp, PASSWORD } from './helpers/identity-app.js';
import { totpCodeAt } from '../src/identity/totp.js';
import { hashToken } from '../src/identity/sessions.js';

const T0 = Date.parse('2026-12-22T10:00:00Z');
const STALE = 11 * 60_000;
const SID = 'nvr_sid';

/** A signed-in client for a new user, with TOTP set up when asked; the clock is set to T0 first. */
async function signedIn(w, setClock, email, { totp = false } = {}) {
  setClock(T0);
  await w.addUser(email, { member: true, staff: 'super_admin' });
  const c = w.client();
  assert.equal((await c.call('POST', '/api/auth/sign-in', { email, password: PASSWORD })).status, 200);
  if (!totp) return { c, secret: null };
  const secret = (await c.call('POST', '/api/me/mfa/totp', {})).body.data.secret;
  assert.equal((await c.call('POST', '/api/me/mfa/totp/confirm', { code: totpCodeAt(secret, T0) })).status, 200);
  return { c, secret };
}

/** The session row behind a client's cookie. */
async function sessionOf(w, c) {
  const { rows: [row] } = await w.t.admin.query('select auth_at, amr from app.sessions where token_hash = $1', [hashToken(c.jar.get(SID))]);
  return row;
}

describe('with TOTP standing in for passkeys (the default)', () => {
  let clock = T0;
  let w;
  const setClock = (at) => { clock = at; };
  before(async () => { w = await openIdentityApp({ now: () => clock }); });
  after(() => w.close());

  test('a stale sign-in is asked to confirm; the password makes it fresh again', async () => {
    const { c } = await signedIn(w, setClock, 'pia@example.com');
    assert.equal((await c.call('POST', '/api/probe/sensitive', {})).status, 200, 'fresh from sign-in');
    clock = T0 + STALE;
    const stale = await c.call('POST', '/api/probe/sensitive', {});
    assert.equal(stale.status, 401);
    assert.equal(stale.body.code, 'STEP_UP_REQUIRED');
    assert.equal(stale.body.error, "Confirm it's you to continue.");

    const wrong = await c.call('POST', '/api/auth/step-up', { password: 'not the password' });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.code, 'INVALID_CREDENTIALS');
    const good = await c.call('POST', '/api/auth/step-up', { password: PASSWORD });
    assert.equal(good.status, 200);
    assert.equal(good.body.data.authAt, new Date(clock).toISOString(), 'auth time is now, never ahead');
    assert.equal((await c.call('POST', '/api/probe/sensitive', {})).status, 200);
    assert.deepEqual((await sessionOf(w, c)).amr, ['pwd']);
  });

  test('without TOTP a passkey-only action still asks, naming TOTP as the way', async () => {
    const { c } = await signedIn(w, setClock, 'kai@example.com');
    const res = await c.call('POST', '/api/probe/kill-switch', {});
    assert.equal(res.status, 401);
    assert.equal(res.body.code, 'STEP_UP_REQUIRED');
    assert.equal(res.body.method, 'totp');
  });

  test('with TOTP on, a step-up needs the code; it records otp, and the same code is not taken twice', async () => {
    const { c, secret } = await signedIn(w, setClock, 'tom@example.com', { totp: true });
    clock = T0 + STALE;
    const noCode = await c.call('POST', '/api/auth/step-up', { password: PASSWORD });
    assert.equal(noCode.status, 401);
    assert.equal(noCode.body.code, 'INVALID_CREDENTIALS');
    const code = totpCodeAt(secret, clock);
    const good = await c.call('POST', '/api/auth/step-up', { password: PASSWORD, code });
    assert.equal(good.status, 200);
    const row = await sessionOf(w, c);
    assert.deepEqual(row.amr, ['pwd', 'otp']);
    assert.equal(new Date(row.auth_at).getTime(), clock);
    assert.equal((await c.call('POST', '/api/probe/kill-switch', {})).status, 200, 'TOTP stands in for a passkey');
    assert.equal((await c.call('POST', '/api/auth/step-up', { password: PASSWORD, code })).status, 401, 'replay');
  });

  test('step-up is for signed-in users, checks its body and is held back after repeated failures', async () => {
    const anon = w.client();
    assert.equal((await anon.call('POST', '/api/auth/step-up', { password: PASSWORD })).body.code, 'UNAUTHENTICATED');
    const { c } = await signedIn(w, setClock, 'ray@example.com');
    assert.equal((await c.call('POST', '/api/auth/step-up', { password: PASSWORD, extra: 1 })).status, 400);
    assert.equal((await c.call('POST', '/api/auth/step-up', { password: PASSWORD }, { Origin: 'http://evil.example' })).status, 403);
    for (let i = 0; i < 6; i += 1) await c.call('POST', '/api/auth/step-up', { password: 'wrong' });
    const held = await c.call('POST', '/api/auth/step-up', { password: PASSWORD });
    assert.equal(held.status, 429);
    assert.equal(held.body.code, 'RATE_LIMITED');
    assert.ok(Number(held.headers.get('retry-after')) > 0);
  });

  test('the owner is told once, at the 10th failed step-up in a row, as for sign-in', async () => {
    const { c } = await signedIn(w, setClock, 'nia@example.com');
    const userId = (await c.call('GET', '/api/me')).body.data.user.id;
    const mine = () => w.notified.filter((e) => e.userId === userId);
    for (let i = 0; i < 12; i += 1) {
      await c.call('POST', '/api/auth/step-up', { password: 'wrong' });
      clock += 16 * 60_000; // past each backoff, so every attempt is checked and counted
      if (i === 8) assert.equal(mine().length, 0, 'not before the 10th');
    }
    assert.deepEqual(mine(), [{ kind: 'sign_in_failures', userId }]);
  });

  test('a passkey step-up goes through the lane B hook; without one it is refused', async () => {
    const { c } = await signedIn(w, setClock, 'wes@example.com');
    const res = await c.call('POST', '/api/auth/step-up', { webauthn: { id: 'x' } });
    assert.equal(res.status, 401);
    assert.equal(res.body.code, 'INVALID_CREDENTIALS');
  });
});

describe('with NVR_APP_PASSKEY_REQUIRED_STEPUP on', () => {
  let clock = T0;
  let w;
  let verified = true;
  const setClock = (at) => { clock = at; };
  before(async () => {
    w = await openIdentityApp({
      now: () => clock, totpForPasskey: false, extendIdentity: () => ({ passkeyStepUp: async () => verified }),
    });
  });
  after(() => w.close());

  test('a TOTP step-up no longer opens a passkey-only action; a passkey does', async () => {
    const { c, secret } = await signedIn(w, setClock, 'pat@example.com', { totp: true });
    clock = T0 + STALE;
    assert.equal((await c.call('POST', '/api/auth/step-up', { password: PASSWORD, code: totpCodeAt(secret, clock) })).status, 200);
    const res = await c.call('POST', '/api/probe/kill-switch', {});
    assert.equal(res.status, 401);
    assert.equal(res.body.method, 'passkey');
    verified = false;
    assert.equal((await c.call('POST', '/api/auth/step-up', { webauthn: { id: 'x' } })).status, 401);
    verified = true;
    assert.equal((await c.call('POST', '/api/auth/step-up', { webauthn: { id: 'x' } })).status, 200);
    assert.deepEqual((await sessionOf(w, c)).amr, ['webauthn']);
    assert.equal((await c.call('POST', '/api/probe/kill-switch', {})).status, 200);
  });
});
