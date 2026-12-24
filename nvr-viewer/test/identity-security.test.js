// Identity security tests (spec §14.5, ASVS V2, V3). Each section belongs to the lane that built the code
// under test and has its own setup, so sections can be added without touching each other.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openIdentityWorld, tokenIn, PUBLIC_URL } from './helpers/identity-world.js';
import { createVirtualAuthenticator } from './helpers/virtual-authenticator.js';
import { callRoute } from './helpers/route-call.js';
import { createRecovery, RecoveryError } from '../src/identity/recovery.js';
import { authRecoveryRoutes } from '../src/web/auth-recovery-routes.js';
import { createPasskeys, PasskeyError } from '../src/identity/webauthn.js';
import { createMailer } from '../src/identity/email/mailers.js';
import { createOutboxWorker } from '../src/identity/email/worker.js';
import { verifyPassword } from '../src/identity/passwords.js';
import { openIdentityApp, PASSWORD as APP_PASSWORD } from './helpers/identity-app.js';
import { totpCodeAt } from '../src/identity/totp.js';
import { hashToken, newToken } from '../src/identity/sessions.js';

// ===== Recovery tokens, email enumeration and WebAuthn (identity lane B) =====
describe('recovery, email and passkeys', () => {
  const RP = 'nvr.example.com';
  const ORIGIN = 'https://nvr.example.com';
  const PASSWORD = 'violet harbour lantern 42';
  /** Our token format (32 random bytes, base64url) inside a link or a cookie. */
  const TOKEN_RE = /token=[A-Za-z0-9_-]{43}|nvr_sid=[A-Za-z0-9_-]{43}/;
  let w; let recovery; let routes; let passkeys;
  const isRecovery = (code) => (err) => err instanceof RecoveryError && err.code === code;
  const isPasskey = (code) => (err) => err instanceof PasskeyError && err.code === code;

  before(async () => {
    w = await openIdentityWorld();
    recovery = createRecovery({
      sys: w.t.systemFor('src/identity/recovery.js'), outbox: w.outbox, throttle: w.throttle, sessions: w.sessions,
      publicUrl: PUBLIC_URL, now: w.clock.now,
    });
    routes = authRecoveryRoutes({ recovery, throttle: w.throttle });
    passkeys = createPasskeys({
      sys: w.t.systemFor('src/identity/webauthn.js'), config: { available: true, rpID: RP, origin: ORIGIN }, now: w.clock.now,
    });
  });
  after(() => w.t.close());

  const resetLinkFor = async (email) => {
    await w.clearMail();
    await recovery.forgot({ email, ip: '203.0.113.1' });
    return tokenIn((await w.mails())[0].text);
  };

  test('a reset token works once; a second use and a used email-change token are refused', async () => {
    await w.user('sec-a@example.com');
    const token = await resetLinkFor('sec-a@example.com');
    await recovery.reset({ token, password: PASSWORD });
    await assert.rejects(recovery.reset({ token, password: 'a different long password 1' }), isRecovery('TOKEN_INVALID'));
    const b = await w.user('sec-b@example.com');
    await w.clearMail();
    await recovery.requestEmailChange({ userId: b, newEmail: 'sec-b2@example.com', ip: '203.0.113.2' });
    const change = tokenIn((await w.mails())[0].text);
    await recovery.verifyEmail({ token: change });
    await assert.rejects(recovery.verifyEmail({ token: change }), isRecovery('TOKEN_INVALID'));
  });

  test('after a reset: older links are dead, sessions are over, and the old password no longer works', async () => {
    const userId = await w.user('sec-c@example.com');
    const { token: cookie } = await w.sessions.create({ userId, amr: ['pwd'] });
    const older = await resetLinkFor('sec-c@example.com');
    const admin = await recovery.issueResetLink({ actorUserId: userId, userId });
    await assert.rejects(recovery.reset({ token: older, password: PASSWORD }), isRecovery('TOKEN_INVALID'), 'the admin link replaced it');
    await recovery.reset({ token: tokenIn(admin.link), password: PASSWORD });
    assert.equal(await w.sessions.lookup(cookie), null);
    const { rows: [{ phc }] } = await w.t.admin.query('select phc from app.password_credentials where user_id = $1', [userId]);
    assert.ok(await verifyPassword(phc, PASSWORD));
    assert.equal(await verifyPassword(phc, 'the old password was this'), false);
    await assert.rejects(recovery.reset({ token: tokenIn(admin.link), password: PASSWORD }), isRecovery('TOKEN_INVALID'));
  });

  test('email enumeration: forgot and change email answer the same for known and unknown addresses', async () => {
    await w.user('sec-known@example.com');
    const asked = [];
    for (const email of ['sec-known@example.com', 'sec-unknown@example.com']) {
      const res = await callRoute(routes, 'POST', '/api/auth/forgot', { body: { email }, context: { ip: `198.51.100.${asked.length + 1}` } });
      asked.push({ status: res.statusCode, body: res.body, headers: Object.keys(res.headers).sort() });
    }
    assert.deepEqual(asked[0], asked[1]);
    const userId = await w.user('sec-mover@example.com');
    const ctx = { principal: { kind: 'user', userId, authAt: w.clock.now() }, now: w.clock.now() };
    const taken = await callRoute(routes, 'POST', '/api/me/email', { body: { newEmail: 'sec-known@example.com' }, context: ctx });
    const free = await callRoute(routes, 'POST', '/api/me/email', { body: { newEmail: 'sec-free@example.com' }, context: ctx });
    assert.deepEqual([taken.statusCode, taken.body], [free.statusCode, free.body]);
  });

  test('WebAuthn: the wrong origin, the wrong RP ID and a reused challenge are each refused', async () => {
    const userId = await w.user('sec-pk@example.com');
    const auth = createVirtualAuthenticator({ rpId: RP, origin: ORIGIN });
    await passkeys.register({ userId, response: auth.create(await passkeys.registrationOptions({ userId })) });
    const wrongOrigin = auth.get(await passkeys.authenticationOptions(), { origin: 'https://nvr.example.com.evil.test' });
    await assert.rejects(passkeys.authenticate({ response: wrongOrigin }), isPasskey('PASSKEY_FAILED'));
    const wrongRp = auth.get(await passkeys.authenticationOptions(), { rpId: 'example.org' });
    await assert.rejects(passkeys.authenticate({ response: wrongRp }), isPasskey('PASSKEY_FAILED'));
    const good = auth.get(await passkeys.authenticationOptions());
    await passkeys.authenticate({ response: good });
    await assert.rejects(passkeys.authenticate({ response: good }), isPasskey('PASSKEY_FAILED'), 'a reused challenge');
  });

  test('WebAuthn: a recorded sign-in does not verify against a fresh challenge', async () => {
    const recorded = JSON.parse(await readFile(new URL('./fixtures/webauthn-recorded.json', import.meta.url), 'utf8'));
    await passkeys.authenticationOptions();
    await assert.rejects(passkeys.authenticate({ response: recorded.authentication }), isPasskey('PASSKEY_FAILED'));
  });

  test('no secrets in logs: reset links and tokens never reach stdout, stderr or the mail log line', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'nvr-sec-mail-'));
    const lines = [];
    const write = { out: process.stdout.write, err: process.stderr.write };
    const capture = (chunk) => { lines.push(String(chunk)); return true; };
    try {
      await w.user('sec-log@example.com');
      process.stdout.write = capture;
      process.stderr.write = capture;
      const token = await resetLinkFor('sec-log@example.com');
      const mailer = createMailer({ kind: 'dev', from: 'NVR <no-reply@x>', devFile: path.join(dir, 'mail.log'), log: { info: (m) => lines.push(m) } });
      const worker = createOutboxWorker({ db: w.t.systemFor('src/identity/email/worker.js'), sealer: w.sealer, mailer, from: 'x', now: w.clock.now, log: { info: (m) => lines.push(m), warn: (m) => lines.push(m) } });
      await worker.runOnce();
      await recovery.reset({ token, password: PASSWORD });
      process.stdout.write = write.out;
      process.stderr.write = write.err;
      const text = lines.join('\n');
      assert.ok(lines.some((l) => l.includes('written to the dev outbox')), 'the mail was logged');
      assert.ok(!TOKEN_RE.test(text), 'no token in the logs');
      assert.ok(!text.includes(token) && !text.includes(PASSWORD) && !text.includes('sec-log@example.com'));
      assert.ok((await readFile(path.join(dir, 'mail.log'), 'utf8')).includes(token), 'the link is only in the dev outbox file');
    } finally {
      process.stdout.write = write.out;
      process.stderr.write = write.err;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ===== Sign-in, sessions, throttling, TOTP and logs (identity lane A: T2.1, T2.4, T2.5, T2.7) =====
describe('sign-in, sessions and TOTP', () => {
  const T0 = Date.parse('2026-12-22T10:00:00Z');
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  /** Past every throttle window (the account's failures reset after a day). */
  const PAST_THROTTLES = DAY + HOUR;
  let clock = T0;
  let w;
  before(async () => { w = await openIdentityApp({ now: () => clock }); });
  after(() => w.close());

  const signIn = (c, email, password = APP_PASSWORD) => c.call('POST', '/api/auth/sign-in', { email, password });
  const sid = (c) => c.jar.get('nvr_sid');
  const liveSession = async (token) => (await w.t.admin.query(
    'select id from app.sessions where token_hash = $1 and revoked_at is null', [hashToken(token)])).rows.length > 0;
  const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

  /** A user with TOTP set up through the routes, signed out again; returns the secret. */
  async function totpUser(email) {
    await w.addUser(email);
    const c = w.client();
    await signIn(c, email);
    const secret = (await c.call('POST', '/api/me/mfa/totp', {})).body.data.secret;
    assert.equal((await c.call('POST', '/api/me/mfa/totp/confirm', { code: totpCodeAt(secret, clock) })).status, 200);
    return secret;
  }

  test('timing: a wrong password for a known and an unknown email take the same time (median of 20, within 15%)', async () => {
    await w.addUser('time-known@example.com');
    const c = w.client();
    const known = [];
    const unknown = [];
    const timed = async (email) => {
      clock += PAST_THROTTLES;
      const start = process.hrtime.bigint();
      const res = await signIn(c, email, 'wrong password entirely');
      assert.equal(res.status, 401);
      return Number(process.hrtime.bigint() - start) / 1e6;
    };
    await timed('warm-up@example.com');
    for (let i = 0; i < 20; i += 1) {
      known.push(await timed('time-known@example.com'));
      unknown.push(await timed(`time-nobody-${i}@example.com`));
    }
    const [k, u] = [median(known), median(unknown)];
    assert.ok(Math.abs(k - u) / Math.max(k, u) <= 0.15, `known ${k.toFixed(1)} ms, unknown ${u.toFixed(1)} ms`);
  });

  test('fixation: a session id planted before sign-in is never adopted, and 2FA gives a new one', async () => {
    clock += PAST_THROTTLES;
    await w.addUser('fix@example.com');
    const c = w.client();
    const planted = newToken();
    c.jar.set('nvr_sid', planted);
    assert.equal((await signIn(c, 'fix@example.com')).status, 200);
    assert.notEqual(sid(c), planted);
    assert.equal(await liveSession(planted), false);
    const first = sid(c);
    assert.equal((await signIn(c, 'fix@example.com')).status, 200);
    assert.notEqual(sid(c), first, 'signing in again makes a new session');
    assert.equal(await liveSession(first), false, 'and ends the one presented');

    const secret = await totpUser('fix-2fa@example.com');
    const t = w.client();
    t.jar.set('nvr_sid', planted);
    assert.deepEqual((await signIn(t, 'fix-2fa@example.com')).body.data.next, 'mfa');
    clock += 30_000;
    assert.equal((await t.call('POST', '/api/auth/mfa', { code: totpCodeAt(secret, clock) })).status, 200);
    assert.notEqual(sid(t), planted);
    assert.equal(await liveSession(sid(t)), true);
  });

  test('expiry: idle after 30 days, absolute after 90 even when used, and a password change ends other sessions', async () => {
    clock += PAST_THROTTLES;
    await w.addUser('exp@example.com');
    const idle = w.client();
    await signIn(idle, 'exp@example.com');
    const busy = w.client();
    await signIn(busy, 'exp@example.com');
    const start = clock;
    for (let day = 25; day < 90; day += 20) {
      clock = start + day * DAY;
      assert.equal((await busy.call('GET', '/api/probe/signed-in')).status, 200, `day ${day}`);
    }
    assert.equal((await idle.call('GET', '/api/probe/signed-in')).body.code, 'UNAUTHENTICATED', 'idle past 30 days');
    clock = start + 90 * DAY + 1;
    assert.equal((await busy.call('GET', '/api/probe/signed-in')).body.code, 'UNAUTHENTICATED', 'absolute 90 days');

    const a = w.client();
    const b = w.client();
    await signIn(a, 'exp@example.com');
    await signIn(b, 'exp@example.com');
    const next = 'a brand new passphrase 77';
    assert.equal((await a.call('POST', '/api/me/password', { current: APP_PASSWORD, next })).status, 200);
    assert.equal((await b.call('GET', '/api/probe/signed-in')).body.code, 'UNAUTHENTICATED');
    assert.equal((await a.call('GET', '/api/probe/signed-in')).status, 200, 'the session that changed it stays');
  });

  test('throttling: an account backs off after 5 failures (an unknown email just the same), an address after 30', async () => {
    clock += PAST_THROTTLES;
    await w.addUser('lock@example.com');
    const c = w.client();
    const noticesBefore = w.notified.length;
    for (let i = 0; i < 6; i += 1) assert.equal((await signIn(c, 'lock@example.com', 'nope nope nope')).status, 401);
    const held = await signIn(c, 'lock@example.com');
    assert.equal(held.status, 429, 'even the right password waits');
    assert.equal(held.body.code, 'RATE_LIMITED');
    assert.ok(Number(held.headers.get('retry-after')) >= 1);
    assert.equal(w.notified.length, noticesBefore, 'the owner is told at 10 failures, not before');

    clock += PAST_THROTTLES;
    const statuses = [];
    for (let i = 0; i < 7; i += 1) statuses.push((await signIn(c, 'nobody-here@example.com')).status);
    assert.deepEqual(statuses, [...Array(6).fill(401), 429], 'an unknown email is held back the same way, so it tells nothing');

    clock += PAST_THROTTLES;
    for (let i = 0; i < 30; i += 1) await signIn(c, `spray-${i}@example.com`, 'spray password 1');
    assert.equal((await signIn(c, 'lock@example.com')).status, 429, 'the address is held back for every account');
  });

  test('TOTP replay: a code that signed in once is refused the second time, within its window', async () => {
    clock += PAST_THROTTLES;
    const secret = await totpUser('replay@example.com');
    clock += 30_000;
    const code = totpCodeAt(secret, clock);
    const once = w.client();
    await signIn(once, 'replay@example.com');
    assert.equal((await once.call('POST', '/api/auth/mfa', { code })).status, 200);
    const twice = w.client();
    await signIn(twice, 'replay@example.com');
    const res = await twice.call('POST', '/api/auth/mfa', { code });
    assert.equal(res.status, 401);
    assert.equal(res.body.code, 'INVALID_CODE');
  });

  test('no secrets in logs: passwords, session tokens, TOTP secrets and codes never reach stdout, stderr, audit or notices', async () => {
    clock += PAST_THROTTLES;
    const lines = [];
    const write = { out: process.stdout.write, err: process.stderr.write };
    const capture = (chunk) => { lines.push(String(chunk)); return true; };
    const seen = [];
    try {
      process.stdout.write = capture;
      process.stderr.write = capture;
      const secret = await totpUser('quiet@example.com');
      const c = w.client();
      await signIn(c, 'quiet@example.com', 'a wrong password here');
      await signIn(c, 'quiet@example.com');
      seen.push(c.jar.get('nvr_mfa'));
      clock += 30_000;
      const code = totpCodeAt(secret, clock);
      await c.call('POST', '/api/auth/mfa', { code });
      seen.push(sid(c), secret, code);
      const codes = (await c.call('POST', '/api/me/recovery-codes', {})).body.data.recoveryCodes;
      seen.push(...codes);
    } finally {
      process.stdout.write = write.out;
      process.stderr.write = write.err;
    }
    const text = [...lines, JSON.stringify(w.audited), JSON.stringify(w.notified)].join('\n');
    for (const s of [APP_PASSWORD, 'a wrong password here', ...seen]) {
      assert.ok(typeof s === 'string' && s.length > 0);
      assert.ok(!text.includes(s), 'a secret reached a log');
    }
    assert.ok(!/nvr_sid=|nvr_mfa=|\$argon2/.test(text), 'no cookie or password hash');
  });
});
