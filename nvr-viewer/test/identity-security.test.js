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
