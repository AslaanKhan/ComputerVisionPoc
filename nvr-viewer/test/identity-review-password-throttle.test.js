// Security review (finding 3): POST /api/me/password guesses the current password, so it counts against the
// same sign-in throttle as sign-in and step-up: wrong answers lock the account for a while (429 with
// Retry-After), the 10th in a row emails the owner, and a right one starts the count over.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openIdentityApp, PASSWORD } from './helpers/identity-app.js';
import { SIGN_IN_LIMITS } from '../src/identity/throttle.js';

const T0 = Date.parse('2026-12-22T10:00:00Z');
let clock = T0;
let w;
before(async () => { w = await openIdentityApp({ now: () => clock }); });
after(() => w.close());

const NEXT = 'a much better passphrase 7';

test('wrong current passwords lock the change like a sign-in, and the 10th tells the owner', async () => {
  clock = T0;
  const id = await w.addUser('guess@example.com');
  const c = await w.signIn('guess@example.com');
  const guess = () => c.call('POST', '/api/me/password', { current: 'not the password at all', next: NEXT });
  for (let i = 0; i < SIGN_IN_LIMITS.accountFreeFailures; i += 1) {
    assert.equal((await guess()).body.code, 'INVALID_CREDENTIALS');
  }
  // The 6th failure locks the account; the next try is refused before the hash.
  assert.equal((await guess()).body.code, 'INVALID_CREDENTIALS');
  const locked = await c.call('POST', '/api/me/password', { current: PASSWORD, next: NEXT });
  assert.deepEqual([locked.status, locked.body.code], [429, 'RATE_LIMITED'], 'even the right password waits');
  assert.ok(Number(locked.headers.get('Retry-After')) >= 1);

  // Step past each lock until the 10th failure in a row.
  for (let n = SIGN_IN_LIMITS.accountFreeFailures + 2; n <= SIGN_IN_LIMITS.notifyOwnerAt; n += 1) {
    clock += SIGN_IN_LIMITS.accountMaxDelayMs + 1000;
    assert.equal((await guess()).body.code, 'INVALID_CREDENTIALS');
  }
  assert.ok(w.notified.some((e) => e.kind === 'sign_in_failures' && e.userId === id), 'the owner is told');
  assert.ok(w.audited.some((e) => e.action === 'auth.password_change' && e.outcome === 'denied' && e.userId === id));

  clock += SIGN_IN_LIMITS.accountMaxDelayMs + 1000;
  const good = await c.call('POST', '/api/me/password', { current: PASSWORD, next: NEXT });
  assert.equal(good.status, 200);
  const row = await w.t.admin.query('select 1 from app.login_throttle where subject = $1', [`acct:${id}`]);
  assert.equal(row.rows.length, 0, 'a right password starts the count over');
});
