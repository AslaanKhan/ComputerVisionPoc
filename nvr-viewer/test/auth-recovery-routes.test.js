// The recovery routes (spec §12.1): forgot and change email always 202, reset and verify-email with
// TOKEN_INVALID for a bad link, RATE_LIMITED with Retry-After, Origin required, strict bodies, step-up
// for an email change.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openIdentityWorld, tokenIn, PUBLIC_URL } from './helpers/identity-world.js';
import { callRoute } from './helpers/route-call.js';
import { createRecovery } from '../src/identity/recovery.js';
import { authRecoveryRoutes, LINK_LIMIT } from '../src/web/auth-recovery-routes.js';
import { PUBLIC, SIGNED_IN } from '../src/web/access-constants.js';
import { BodyError } from '../src/web/http-utils.js';

let w; let routes;
const userCtx = (userId, authAgoMs = 0) => ({ principal: { kind: 'user', userId, authAt: w.clock.now() - authAgoMs }, now: w.clock.now() });

before(async () => {
  w = await openIdentityWorld();
  const recovery = createRecovery({
    sys: w.t.systemFor('src/identity/recovery.js'), outbox: w.outbox, throttle: w.throttle, sessions: w.sessions,
    publicUrl: PUBLIC_URL, now: w.clock.now,
  });
  routes = authRecoveryRoutes({ recovery, throttle: w.throttle });
});
after(() => w.t.close());

test('every route declares its access: the public ones, and change email for a signed-in user', () => {
  const access = Object.fromEntries(routes.map((r) => [String(r.pattern), r.access]));
  assert.equal(access[String(/^\/api\/auth\/forgot$/)], PUBLIC);
  assert.equal(access[String(/^\/api\/auth\/reset$/)], PUBLIC);
  assert.equal(access[String(/^\/api\/auth\/verify-email$/)], PUBLIC);
  assert.equal(access[String(/^\/api\/me\/email$/)], SIGNED_IN);
});

test('forgot answers 202 {sent: true} for a known and an unknown address alike', async () => {
  await w.user('ann@example.com');
  const known = await callRoute(routes, 'POST', '/api/auth/forgot', { body: { email: 'ann@example.com' } });
  const unknown = await callRoute(routes, 'POST', '/api/auth/forgot', { body: { email: 'zed@example.com' } });
  for (const res of [known, unknown]) {
    assert.equal(res.statusCode, 202);
    assert.deepEqual(res.body, { success: true, data: { sent: true }, error: null });
  }
});

test('forgot refuses a request without Origin, an unknown key, and bad JSON', async () => {
  const noOrigin = await callRoute(routes, 'POST', '/api/auth/forgot', { body: { email: 'a@example.com' }, headers: {} });
  assert.equal(noOrigin.statusCode, 403);
  assert.equal(noOrigin.body.code, 'CROSS_ORIGIN');
  const extra = await callRoute(routes, 'POST', '/api/auth/forgot', { body: { email: 'a@example.com', admin: true } });
  assert.equal(extra.statusCode, 400);
  assert.equal(extra.body.code, 'VALIDATION');
  // Bad JSON is a BodyError, which app.js answers with 400.
  await assert.rejects(callRoute(routes, 'POST', '/api/auth/forgot', { rawBody: '{nope' }), BodyError);
});

test('reset with the emailed link sets the password; the link then answers TOKEN_INVALID', async () => {
  await w.clearMail();
  await callRoute(routes, 'POST', '/api/auth/forgot', { body: { email: 'ann@example.com' } });
  const token = tokenIn((await w.mails())[0].text);
  const okRes = await callRoute(routes, 'POST', '/api/auth/reset', { body: { token, password: 'violet harbour lantern 42' } });
  assert.equal(okRes.statusCode, 200);
  assert.deepEqual(okRes.body.data, { reset: true });
  const again = await callRoute(routes, 'POST', '/api/auth/reset', { body: { token, password: 'violet harbour lantern 43' } });
  assert.equal(again.statusCode, 400);
  assert.equal(again.body.code, 'TOKEN_INVALID');
  assert.equal(again.body.error, 'This link has expired or was already used.');
});

test('reset with a weak password: 400 WEAK_PASSWORD with the policy problems', async () => {
  await w.clearMail();
  w.clock.add(3600e3);
  await callRoute(routes, 'POST', '/api/auth/forgot', { body: { email: 'ann@example.com' } });
  const token = tokenIn((await w.mails())[0].text);
  const res = await callRoute(routes, 'POST', '/api/auth/reset', { body: { token, password: 'password' } });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'WEAK_PASSWORD');
  assert.equal(res.body.error, 'Use at least 12 characters.');
  assert.deepEqual(res.body.details, ['too_short']);
});

test('verify-email: a bad token is TOKEN_INVALID; a change link moves the address', async () => {
  const bad = await callRoute(routes, 'POST', '/api/auth/verify-email', { body: { token: 'A'.repeat(43) } });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.body.code, 'TOKEN_INVALID');

  const bo = await w.user('bo@example.com');
  await w.clearMail();
  const asked = await callRoute(routes, 'POST', '/api/me/email', { body: { newEmail: 'bo.new@example.com' }, context: userCtx(bo) });
  assert.equal(asked.statusCode, 202);
  assert.deepEqual(asked.body.data, { sent: true });
  const token = tokenIn((await w.mails())[0].text);
  const res = await callRoute(routes, 'POST', '/api/auth/verify-email', { body: { token } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.data, { verified: true });
});

test('change email needs a signed-in account and a sign-in within 10 minutes', async () => {
  const cy = await w.user('cy@example.com');
  const legacy = await callRoute(routes, 'POST', '/api/me/email', { body: { newEmail: 'x@example.com' }, context: { principal: { kind: 'legacy' } } });
  assert.equal(legacy.statusCode, 401);
  assert.equal(legacy.body.code, 'UNAUTHENTICATED');
  const stale = await callRoute(routes, 'POST', '/api/me/email', { body: { newEmail: 'x@example.com' }, context: userCtx(cy, 11 * 60_000) });
  assert.equal(stale.statusCode, 401);
  assert.equal(stale.body.code, 'STEP_UP_REQUIRED');
  const taken = await callRoute(routes, 'POST', '/api/me/email', { body: { newEmail: 'ann@example.com' }, context: userCtx(cy) });
  assert.equal(taken.statusCode, 202, 'a taken address gets the same answer');
});

test('opening links is limited per address: 429 RATE_LIMITED with Retry-After', async () => {
  const ctx = { ip: '198.51.100.77' };
  let last;
  for (let i = 0; i <= LINK_LIMIT.limit; i += 1) {
    last = await callRoute(routes, 'POST', '/api/auth/verify-email', { body: { token: 'B'.repeat(43) }, context: ctx });
  }
  assert.equal(last.statusCode, 429);
  assert.equal(last.body.code, 'RATE_LIMITED');
  assert.match(last.headers['retry-after'], /^\d+$/);
  const other = await callRoute(routes, 'POST', '/api/auth/verify-email', { body: { token: 'B'.repeat(43) }, context: { ip: '198.51.100.78' } });
  assert.equal(other.statusCode, 400);
});
