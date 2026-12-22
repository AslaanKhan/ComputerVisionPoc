// Sign-in throttling and rate limits (spec §10.7): per account (a growing delay after 5 free failures,
// never a permanent lock), per IP (IPv6 grouped by /64, 30 failures per 15 minutes), per email (10
// attempts per 15 minutes, whether or not the account exists), Retry-After, and the fixed-window helper.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './helpers/test-db.js';
import {
  createThrottle, ipSubject, emailSubject, accountSubject, retryAfterSeconds, SIGN_IN_LIMITS,
} from '../src/identity/throttle.js';

const MIN = 60_000;
const START = Date.parse('2026-12-22T10:00:00Z');
const USER = '0190f0c0-0000-7000-8000-0000000000a1';

let t;
let clock = START;
const now = () => clock;
let throttle;
let ips = 0;
/** A fresh address per test, so tests don't share IP counters. */
const freshIp = () => { ips += 1; return `198.51.100.${ips}`; };

before(async () => {
  t = await openTestDb();
  throttle = createThrottle({ db: t.systemFor('src/identity/throttle.js'), now });
});
after(() => t.close());

test('IPv4 addresses are their own subject; IPv6 addresses are grouped by /64', () => {
  assert.equal(ipSubject('203.0.113.9'), 'ip:203.0.113.9');
  assert.equal(ipSubject('::ffff:203.0.113.9'), 'ip:203.0.113.9');
  assert.equal(ipSubject('2001:db8:0:1:aaaa:bbbb:cccc:dddd'), 'ip:2001:db8:0:1::/64');
  assert.equal(ipSubject('2001:DB8::1:2:3:4'), 'ip:2001:db8:0:0::/64');
  assert.equal(ipSubject('2001:0db8:0000:0001::9%eth0'), 'ip:2001:db8:0:1::/64');
  assert.equal(ipSubject('::1'), 'ip:0:0:0:0::/64');
  assert.equal(ipSubject('64:ff9b::192.0.2.33'), 'ip:64:ff9b:0:0::/64');
  assert.equal(ipSubject(''), 'ip:unknown');
  assert.equal(ipSubject('not an address'), 'ip:unknown');
});

test('the email subject is a hash of the normalised address, never the address itself', () => {
  const a = emailSubject('  Ann@Example.COM ');
  assert.equal(a, emailSubject('ann@example.com'));
  assert.match(a, /^email:[0-9a-f]{64}$/);
  assert.ok(!a.includes('ann'));
  assert.equal(accountSubject(USER), `acct:${USER}`);
  assert.match(accountSubject(null, 'nobody@example.com'), /^acct:email:[0-9a-f]{64}$/);
});

test('Retry-After is whole seconds, at least 1', () => {
  assert.equal(retryAfterSeconds(0), 1);
  assert.equal(retryAfterSeconds(1), 1);
  assert.equal(retryAfterSeconds(1001), 2);
  assert.equal(retryAfterSeconds(15 * MIN), 900);
});

test('an account gets 5 free failures, then a growing delay capped at 15 minutes', async () => {
  clock = START;
  const ip = freshIp();
  const email = 'ann@example.com';
  for (let i = 1; i <= 5; i += 1) {
    assert.deepEqual(await throttle.checkSignIn({ ip, email, userId: USER }), { allowed: true });
    const out = await throttle.recordFailure({ ip, email, userId: USER });
    assert.equal(out.accountFailures, i);
  }
  assert.deepEqual(await throttle.checkSignIn({ ip, email, userId: USER }), { allowed: true });
  await throttle.recordFailure({ ip, email, userId: USER }); // 6th: 1 minute
  let verdict = await throttle.checkSignIn({ ip, email, userId: USER });
  assert.deepEqual(verdict, { allowed: false, retryAfter: 60, reason: 'account' });

  const delays = [];
  for (let i = 7; i <= 11; i += 1) {
    clock += 20 * MIN; // past any lock and any 15-minute window
    const out = await throttle.recordFailure({ ip, email, userId: USER });
    delays.push(Math.round((out.lockedUntil - clock) / MIN));
  }
  assert.deepEqual(delays, [2, 4, 8, 15, 15]);
  verdict = await throttle.checkSignIn({ ip, email, userId: USER });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.retryAfter, 900);
  clock += 15 * MIN;
  assert.equal((await throttle.checkSignIn({ ip, email, userId: USER })).allowed, true, 'never a permanent lock');
});

test('the account owner is told at the 10th failure, once', async () => {
  clock = START + 1000 * MIN;
  const user = '0190f0c0-0000-7000-8000-0000000000a2';
  const flags = [];
  for (let i = 1; i <= 11; i += 1) {
    clock += 20 * MIN;
    flags.push((await throttle.recordFailure({ ip: freshIp(), email: 'b@example.com', userId: user })).notifyOwner);
  }
  assert.deepEqual(flags.map((f, i) => (f ? i + 1 : 0)).filter(Boolean), [10]);
});

test('a successful sign-in clears the account counter', async () => {
  clock = START + 2000 * MIN;
  const user = '0190f0c0-0000-7000-8000-0000000000a3';
  const ip = freshIp();
  for (let i = 0; i < 6; i += 1) await throttle.recordFailure({ ip, email: 'c@example.com', userId: user });
  assert.equal((await throttle.checkSignIn({ ip, userId: user })).allowed, false);
  await throttle.recordSuccess({ userId: user });
  assert.equal((await throttle.checkSignIn({ ip, userId: user })).allowed, true);
  assert.equal((await throttle.recordFailure({ ip, userId: user })).accountFailures, 1);
});

test('an unknown email is locked exactly like a real account (no enumeration through the lock)', async () => {
  clock = START + 3000 * MIN;
  const email = 'nobody@example.com';
  for (let i = 0; i < 6; i += 1) {
    clock += 1;
    await throttle.recordFailure({ ip: freshIp(), email, userId: null });
  }
  const verdict = await throttle.checkSignIn({ ip: freshIp(), email, userId: null });
  assert.deepEqual(verdict, { allowed: false, retryAfter: 60, reason: 'account' });
});

test('an IP gets 30 failures per 15-minute window, and a whole IPv6 /64 counts as one', async () => {
  clock = START + 4000 * MIN;
  for (let i = 0; i < 30; i += 1) {
    await throttle.recordFailure({ ip: `2001:db8:5:6::${(i + 1).toString(16)}`, email: `u${i}@example.com`, userId: null });
  }
  const verdict = await throttle.checkSignIn({ ip: '2001:db8:5:6:ffff::1', email: 'fresh@example.com' });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.reason, 'ip');
  assert.equal(verdict.retryAfter, 900);
  assert.equal((await throttle.checkSignIn({ ip: '2001:db8:5:7::1', email: 'fresh2@example.com' })).allowed, true,
    'the next /64 is not affected');
  clock += 15 * MIN;
  assert.equal((await throttle.checkSignIn({ ip: '2001:db8:5:6::1', email: 'fresh3@example.com' })).allowed, true);
});

test('an email gets 10 sign-in attempts per 15 minutes, counted whether or not they fail', async () => {
  clock = START + 5000 * MIN;
  const email = 'dee@example.com';
  for (let i = 0; i < SIGN_IN_LIMITS.emailAttempts; i += 1) {
    assert.equal((await throttle.checkSignIn({ ip: freshIp(), email })).allowed, true, `attempt ${i + 1}`);
  }
  clock += 5 * MIN;
  const verdict = await throttle.checkSignIn({ ip: freshIp(), email: 'DEE@example.com' });
  assert.deepEqual(verdict, { allowed: false, retryAfter: 600, reason: 'email' });
  clock += 10 * MIN;
  assert.equal((await throttle.checkSignIn({ ip: freshIp(), email })).allowed, true);
});

test('the counters live in login_throttle, keyed without the raw email or address', async () => {
  const subjects = (await t.admin.query('select subject from app.login_throttle')).rows.map((r) => r.subject);
  assert.ok(subjects.length > 0);
  for (const s of subjects) {
    assert.match(s, /^(acct:|ip:|email:)/);
    assert.ok(!s.includes('@'), s);
  }
});

test('the fixed-window helper counts per key and window and gives Retry-After', async () => {
  clock = Date.parse('2026-12-22T12:00:10Z');
  const rule = { key: 'share-open:ip:203.0.113.7', limit: 3, windowMs: MIN };
  const seen = [];
  for (let i = 0; i < 4; i += 1) seen.push(await throttle.hit(rule));
  assert.deepEqual(seen.map((v) => v.allowed), [true, true, true, false]);
  assert.equal(seen[3].retryAfter, 50);
  assert.equal(seen[3].count, 4);
  clock = Date.parse('2026-12-22T12:01:00Z');
  assert.equal((await throttle.hit(rule)).allowed, true, 'a new window starts on the minute');
  assert.equal((await throttle.hit({ ...rule, key: 'share-open:ip:203.0.113.8' })).count, 1, 'keys are separate');
});

test('hitAll counts every rule and answers with the strictest', async () => {
  clock = Date.parse('2026-12-22T13:00:00Z');
  const rules = [
    { key: 'forgot:email:x', limit: 1, windowMs: 60 * MIN },
    { key: 'forgot:ip:y', limit: 5, windowMs: 60 * MIN },
  ];
  assert.equal((await throttle.hitAll(rules)).allowed, true);
  const second = await throttle.hitAll(rules);
  assert.equal(second.allowed, false);
  assert.equal(second.retryAfter, 3600);
  assert.equal((await throttle.hit(rules[1])).count, 3, 'the IP rule was counted both times');
});

test('bad rules are refused before any database work', async () => {
  await assert.rejects(throttle.hit({ key: '', limit: 1, windowMs: MIN }), TypeError);
  await assert.rejects(throttle.hit({ key: 'k', limit: 0, windowMs: MIN }), TypeError);
  await assert.rejects(throttle.hit({ key: 'k', limit: 1, windowMs: 10 }), TypeError);
  await assert.rejects(throttle.hit({ key: 'k'.repeat(300), limit: 1, windowMs: MIN }), TypeError);
  await assert.rejects(throttle.checkSignIn({}), TypeError);
});

test('prune drops old windows and idle counters, and keeps live locks', async () => {
  clock = Date.parse('2027-01-10T00:00:00Z'); // past the two weeks rate windows are kept
  const user = '0190f0c0-0000-7000-8000-0000000000a9';
  for (let i = 0; i < 11; i += 1) await throttle.recordFailure({ ip: freshIp(), userId: user });
  const before = (await t.admin.query('select count(*)::int n from app.login_throttle')).rows[0].n;
  const removed = await throttle.prune();
  assert.ok(removed.throttle > 0 && removed.rateLimits > 0, JSON.stringify(removed));
  const left = (await t.admin.query('select subject from app.login_throttle')).rows.map((r) => r.subject);
  assert.ok(left.includes(accountSubject(user)), 'the live lock stays');
  assert.ok(left.length < before);
  assert.equal((await t.admin.query('select count(*)::int n from app.rate_limits')).rows[0].n, 0);
});
