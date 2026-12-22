// Security review (finding 5): a pending email change must not outlive the account's "start over" moments.
// Someone who briefly held the session could ask to move the account to their own address; the owner's
// password reset, password change, 2FA change or "sign out everywhere" must kill that link. All of them end
// the other sessions through sessions.endOthers (security_version), which now also spends the user's
// unspent change_email and verify_email links.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openIdentityWorld, tokenIn, PUBLIC_URL } from './helpers/identity-world.js';
import { createRecovery, RecoveryError } from '../src/identity/recovery.js';

let w; let recovery;
before(async () => {
  w = await openIdentityWorld();
  recovery = createRecovery({
    sys: w.t.systemFor('src/identity/recovery.js'), outbox: w.outbox, throttle: w.throttle, sessions: w.sessions,
    publicUrl: PUBLIC_URL, now: w.clock.now,
  });
});
after(() => w.t.close());

const isInvalid = (err) => err instanceof RecoveryError && err.code === 'TOKEN_INVALID';

/** A pending change of the user's address to the intruder's, and its link. */
async function pendingChange(userId, to) {
  await w.clearMail();
  await recovery.requestEmailChange({ userId, newEmail: to, ip: '203.0.113.120' });
  return tokenIn((await w.mails()).find((m) => m.to === to).text);
}

test('"sign out everywhere" (any security_version bump) kills a pending email change', async () => {
  const uma = await w.user('uma@example.com');
  const token = await pendingChange(uma, 'intruder1@example.com');
  await w.sessions.endOthers(uma, {});
  await assert.rejects(recovery.verifyEmail({ token }), isInvalid);
  const { rows } = await w.t.admin.query('select email::text e from app.users where id = $1', [uma]);
  assert.equal(rows[0].e, 'uma@example.com');
});

test('a password reset kills a pending email change', async () => {
  const vic = await w.user('vic@example.com');
  const change = await pendingChange(vic, 'intruder2@example.com');
  await w.clearMail();
  await recovery.forgot({ email: 'vic@example.com', ip: '203.0.113.121' });
  const reset = tokenIn((await w.mails())[0].text);
  await recovery.reset({ token: reset, password: 'violet harbour lantern 42', ip: '203.0.113.121' });
  await assert.rejects(recovery.verifyEmail({ token: change }), isInvalid);
});

test('a change asked for after the bump still works', async () => {
  const wes = await w.user('wes@example.com');
  await w.sessions.endOthers(wes, {});
  const token = await pendingChange(wes, 'wes.new@example.com');
  assert.deepEqual(await recovery.verifyEmail({ token }), { verified: true });
});
