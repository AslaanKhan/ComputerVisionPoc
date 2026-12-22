// The passkey routes (spec §12.1): usernameless sign-in gives a session cookie; the account page lists,
// adds (step-up), renames and removes passkeys; without a domain the routes say PASSKEYS_UNAVAILABLE.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openIdentityWorld } from './helpers/identity-world.js';
import { createVirtualAuthenticator } from './helpers/virtual-authenticator.js';
import { callRoute } from './helpers/route-call.js';
import { createPasskeys, readWebAuthnConfig } from '../src/identity/webauthn.js';
import { authPasskeyRoutes } from '../src/web/auth-passkey-routes.js';
import { createCookieJar, cookieSettings } from '../src/identity/cookies.js';
import { PUBLIC, SIGNED_IN_SELF } from '../src/web/access-constants.js';

const RP = 'nvr.example.com';
const ORIGIN = 'https://nvr.example.com';
const cookies = createCookieJar(cookieSettings());
let w; let routes; let offRoutes; let audits;

before(async () => {
  w = await openIdentityWorld();
  audits = [];
  const deps = (config) => ({
    passkeys: createPasskeys({ sys: w.t.systemFor('src/identity/webauthn.js'), config, sessions: w.sessions, now: w.clock.now }),
    sessions: w.sessions, cookies, throttle: w.throttle, audit: { write: (e) => { audits.push(e); } }, now: w.clock.now,
  });
  routes = authPasskeyRoutes(deps({ available: true, rpID: RP, origin: ORIGIN }));
  offRoutes = authPasskeyRoutes(deps(readWebAuthnConfig({})));
});
after(() => w.t.close());

const userCtx = (userId, { authAgoMs = 0, sessionId = null } = {}) => ({
  principal: { kind: 'user', userId, sessionId, authAt: w.clock.now() - authAgoMs }, now: w.clock.now(),
});

test('access: sign-in routes are public, the account routes need a signed-in user', () => {
  for (const r of routes) assert.equal(r.access, r.pattern.source.includes('auth') ? PUBLIC : SIGNED_IN_SELF, String(r.pattern));
});

test('add a passkey from the account page, then sign in with it alone', async () => {
  const userId = await w.user('ann@example.com');
  const auth = createVirtualAuthenticator({ rpId: RP, origin: ORIGIN });
  const opts = await callRoute(routes, 'POST', '/api/me/passkeys/options', { body: {}, context: userCtx(userId) });
  assert.equal(opts.statusCode, 200);
  const added = await callRoute(routes, 'POST', '/api/me/passkeys', { body: { webauthn: auth.create(opts.body.data), name: 'Laptop' }, context: userCtx(userId) });
  assert.equal(added.statusCode, 201);
  assert.equal(added.body.data.name, 'Laptop');
  const listed = await callRoute(routes, 'GET', '/api/me/passkeys', { context: userCtx(userId) });
  assert.deepEqual(listed.body.data.items.map((p) => p.id), [added.body.data.id]);

  const signInOpts = await callRoute(routes, 'POST', '/api/auth/passkey/options', { body: {} });
  assert.equal(signInOpts.statusCode, 200);
  const res = await callRoute(routes, 'POST', '/api/auth/passkey/verify', { body: { webauthn: auth.get(signInOpts.body.data) } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.data, { next: 'done' });
  const set = res.headers['set-cookie'];
  const sid = /__Host-nvr_sid=([A-Za-z0-9_-]{43})/.exec(set.join('\n'))[1];
  const session = await w.sessions.lookup(sid);
  assert.equal(session.userId, userId);
  assert.deepEqual([...session.amr], ['webauthn']);
  assert.ok(audits.some((a) => a.action === 'auth.sign_in' && a.method === 'passkey'));
});

test('a failed passkey sign-in is 401 PASSKEY_FAILED and counts against the address', async () => {
  const userId = await w.user('bo@example.com');
  const auth = createVirtualAuthenticator({ rpId: RP, origin: ORIGIN });
  const opts = await callRoute(routes, 'POST', '/api/me/passkeys/options', { body: {}, context: userCtx(userId) });
  await callRoute(routes, 'POST', '/api/me/passkeys', { body: { webauthn: auth.create(opts.body.data) }, context: userCtx(userId) });
  const ip = '198.51.100.9';
  const signInOpts = await callRoute(routes, 'POST', '/api/auth/passkey/options', { body: {}, context: { ip } });
  const res = await callRoute(routes, 'POST', '/api/auth/passkey/verify', { body: { webauthn: auth.get(signInOpts.body.data, { origin: 'https://evil.example' }) }, context: { ip } });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'PASSKEY_FAILED');
  assert.equal(res.headers['set-cookie'], undefined);
  const { rows } = await w.t.admin.query("select failures from app.login_throttle where subject = 'ip:198.51.100.9'");
  assert.equal(rows[0].failures, 1);
});

test('adding, renaming and removing need a sign-in within 10 minutes; the list does not', async () => {
  const userId = await w.user('cy@example.com');
  const stale = userCtx(userId, { authAgoMs: 11 * 60_000 });
  for (const [method, path, body] of [['POST', '/api/me/passkeys/options', {}], ['PATCH', '/api/me/passkeys/0190f0c0-0000-7000-8000-000000000001', { name: 'x' }],
    ['DELETE', '/api/me/passkeys/0190f0c0-0000-7000-8000-000000000001', undefined]]) {
    const res = await callRoute(routes, method, path, { body, context: stale });
    assert.equal(res.statusCode, 401, `${method} ${path}`);
    assert.equal(res.body.code, 'STEP_UP_REQUIRED');
  }
  assert.equal((await callRoute(routes, 'GET', '/api/me/passkeys', { context: stale })).statusCode, 200);
  const legacy = await callRoute(routes, 'GET', '/api/me/passkeys', { context: { principal: { kind: 'legacy' } } });
  assert.equal(legacy.statusCode, 401);
});

test('rename and remove: 404 for an unknown or someone else\'s passkey', async () => {
  const userId = await w.user('di@example.com');
  const auth = createVirtualAuthenticator({ rpId: RP, origin: ORIGIN });
  const opts = await callRoute(routes, 'POST', '/api/me/passkeys/options', { body: {}, context: userCtx(userId) });
  const { body: { data: item } } = await callRoute(routes, 'POST', '/api/me/passkeys', { body: { webauthn: auth.create(opts.body.data) }, context: userCtx(userId) });
  const eve = await w.user('eve2@example.com');
  const path = `/api/me/passkeys/${item.id}`;
  assert.equal((await callRoute(routes, 'PATCH', path, { body: { name: 'mine now' }, context: userCtx(eve) })).statusCode, 404);
  assert.equal((await callRoute(routes, 'DELETE', path, { context: userCtx(eve) })).statusCode, 404);
  const renamed = await callRoute(routes, 'PATCH', path, { body: { name: 'Phone' }, context: userCtx(userId) });
  assert.equal(renamed.body.data.name, 'Phone');
  assert.equal((await callRoute(routes, 'PATCH', path, { body: { name: '' }, context: userCtx(userId) })).statusCode, 400);
  assert.equal((await callRoute(routes, 'DELETE', path, { context: userCtx(userId) })).statusCode, 204);
  assert.equal((await callRoute(routes, 'DELETE', path, { context: userCtx(userId) })).statusCode, 404);
});

test('without a domain: PASSKEYS_UNAVAILABLE, and the list still answers', async () => {
  const userId = await w.user('off@example.com');
  for (const [path, ctx] of [['/api/auth/passkey/options', {}], ['/api/me/passkeys/options', userCtx(userId)]]) {
    const res = await callRoute(offRoutes, 'POST', path, { body: {}, context: ctx });
    assert.equal(res.statusCode, 409, path);
    assert.equal(res.body.code, 'PASSKEYS_UNAVAILABLE');
  }
  const verify = await callRoute(offRoutes, 'POST', '/api/auth/passkey/verify', { body: { webauthn: { id: 'a', rawId: 'a', type: 'public-key', response: { clientDataJSON: 'e30' } } } });
  assert.equal(verify.body.code, 'PASSKEYS_UNAVAILABLE');
  assert.deepEqual((await callRoute(offRoutes, 'GET', '/api/me/passkeys', { context: userCtx(userId) })).body.data, { items: [] });
});

test('bodies are strict, Origin is required, and sign-in options are limited per address', async () => {
  const noOrigin = await callRoute(routes, 'POST', '/api/auth/passkey/options', { body: {}, headers: {} });
  assert.equal(noOrigin.body.code, 'CROSS_ORIGIN');
  const extra = await callRoute(routes, 'POST', '/api/auth/passkey/verify', { body: { webauthn: {}, userId: 'x' } });
  assert.equal(extra.statusCode, 400);
  let last;
  for (let i = 0; i < 31; i += 1) last = await callRoute(routes, 'POST', '/api/auth/passkey/options', { body: {}, context: { ip: '198.51.100.50' } });
  assert.equal(last.statusCode, 429);
  assert.equal(last.body.code, 'RATE_LIMITED');
  assert.ok(Number(last.headers['retry-after']) > 0);
});
