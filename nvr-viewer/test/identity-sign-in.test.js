// T2.4 sign-in, sign-out, /api/me and the request context for real principals (spec §10.3, §12.1), over
// HTTP on a PGlite database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openIdentityApp, PASSWORD } from './helpers/identity-app.js';
import { seedCatalogue, seedOrg, seedMembership, ownerRole } from './helpers/db-seed.js';
import { createPasswordHasher, PasswordHashBusyError } from '../src/identity/passwords.js';
import { createSignIn } from '../src/identity/sign-in.js';

let w; let ann;
before(async () => {
  w = await openIdentityApp();
  await seedCatalogue(w.t.admin);
  ann = await w.addUser('ann@example.com');
  const org = await seedOrg(w.t.admin, { slug: 'moreyeahs' });
  await seedMembership(w.t.admin, org, ann, await ownerRole(w.t.admin));
});
after(() => w.close());

const signIn = (c, email = 'ann@example.com', password = PASSWORD, headers) => c.call('POST', '/api/auth/sign-in', { email, password }, headers);

test('a right password signs in: a session cookie, then /api/me answers', async () => {
  const c = w.client();
  const res = await signIn(c);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, { next: 'done' });
  const cookie = res.headers.getSetCookie().find((l) => l.startsWith('nvr_sid='));
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  const me = await c.call('GET', '/api/me');
  assert.equal(me.status, 200);
  assert.equal(me.body.data.user.email, 'ann@example.com');
  assert.deepEqual(me.body.data.user.mfa, { totp: false, passkeys: 0 });
  assert.deepEqual(me.body.data.orgs.map((o) => [o.name, o.role, o.isActive]), [['moreyeahs', 'Owner', true]]);
  assert.ok(me.body.data.capabilities, 'the capability document comes along');
  assert.ok(me.headers.get('x-nvr-policy'));
});

test('a wrong password, an unknown email, a disabled account all get the same 401 INVALID_CREDENTIALS', async () => {
  await w.addUser('off@example.com', { status: 'disabled' });
  const answers = [];
  for (const [email, pw] of [['ann@example.com', 'wrong password entirely'], ['nobody@example.com', PASSWORD], ['off@example.com', PASSWORD]]) {
    const res = await signIn(w.client(), email, pw);
    answers.push([res.status, res.body.code, res.body.error]);
    assert.equal(res.headers.getSetCookie().length, 0, 'no cookie on a failure');
  }
  assert.equal(new Set(answers.map((a) => JSON.stringify(a))).size, 1, JSON.stringify(answers));
  assert.deepEqual(answers[0].slice(0, 2), [401, 'INVALID_CREDENTIALS']);
});

test('nobody signed in: every non-public route answers 401 UNAUTHENTICATED', async () => {
  const c = w.client();
  for (const [method, path] of [['GET', '/api/me'], ['GET', '/api/me/sessions'], ['GET', '/api/probe/signed-in'], ['POST', '/api/probe/sensitive']]) {
    const res = await c.call(method, path, method === 'POST' ? {} : undefined);
    assert.equal(res.status, 401, path);
    assert.equal(res.body.code, 'UNAUTHENTICATED', path);
  }
  const forged = await c.call('GET', '/api/me', undefined, { Cookie: `nvr_sid=${'A'.repeat(43)}` });
  assert.equal(forged.status, 401);
});

test('the sign-in route needs an Origin, a JSON body and no unknown fields', async () => {
  const c = w.client();
  assert.equal((await signIn(c, 'ann@example.com', PASSWORD, { Origin: '' })).body.code, 'CROSS_ORIGIN');
  const extra = await c.call('POST', '/api/auth/sign-in', { email: 'ann@example.com', password: PASSWORD, admin: true });
  assert.equal(extra.status, 400);
  assert.equal(extra.body.code, 'VALIDATION');
  assert.ok(!JSON.stringify(extra.body).includes(PASSWORD), 'the answer never echoes the password');
});

test('signing in again ends the old session (no fixation); sign-out ends this one and clears the cookie', async () => {
  const c = w.client();
  await signIn(c);
  const first = c.jar.get('nvr_sid');
  await signIn(c);
  const second = c.jar.get('nvr_sid');
  assert.notEqual(first, second);
  assert.equal((await c.call('GET', '/api/me', undefined, { Cookie: `nvr_sid=${first}` })).status, 401, 'the old token is dead');
  const out = await c.call('POST', '/api/auth/sign-out', {});
  assert.equal(out.status, 204);
  assert.equal(c.jar.has('nvr_sid'), false);
  assert.equal((await c.call('GET', '/api/me', undefined, { Cookie: `nvr_sid=${second}` })).status, 401);
});

test('the device list, ending one session and "sign out everywhere" (keeps this one)', async () => {
  const phone = w.client();
  const laptop = w.client();
  await signIn(phone);
  await signIn(laptop);
  const list = await laptop.call('GET', '/api/me/sessions');
  assert.equal(list.status, 200);
  const mine = list.body.data.items.filter((s) => s.current);
  assert.equal(mine.length, 1);
  assert.ok(list.body.data.items.length >= 2);
  assert.deepEqual(Object.keys(list.body.data.items[0]).sort(), ['createdAt', 'current', 'id', 'ip', 'lastSeenAt', 'userAgent']);
  const all = await laptop.call('POST', '/api/me/sessions/revoke-all', {});
  assert.deepEqual(all.body.data, { revoked: true });
  assert.equal((await phone.call('GET', '/api/me')).status, 401, 'the phone is signed out');
  assert.equal((await laptop.call('GET', '/api/me')).status, 200, 'this session stays');
  const other = w.client();
  await signIn(other);
  const otherId = (await other.call('GET', '/api/me/sessions')).body.data.items.find((s) => s.current).id;
  assert.equal((await laptop.call('DELETE', `/api/me/sessions/${otherId}`)).status, 204);
  assert.equal((await other.call('GET', '/api/me')).status, 401);
  assert.equal((await laptop.call('DELETE', `/api/me/sessions/${otherId}`)).status, 404, 'already ended');
  assert.equal((await laptop.call('DELETE', '/api/me/sessions/not-a-uuid')).status, 404);
});

test('PATCH /api/me changes the profile; unknown fields are refused', async () => {
  const c = w.client();
  await signIn(c);
  const res = await c.call('PATCH', '/api/me', { displayName: 'Ann K', timezone: 'Asia/Kolkata' });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.displayName, 'Ann K');
  assert.equal(res.body.data.timezone, 'Asia/Kolkata');
  assert.equal((await c.call('PATCH', '/api/me', { email: 'x@y.z' })).status, 400);
  assert.equal((await c.call('PATCH', '/api/me', { timezone: 'Mars/Olympus' })).status, 400);
  assert.equal((await c.call('PATCH', '/api/me', { displayName: 'N'.repeat(100) })).body.data.displayName, 'N'.repeat(100));
  const long = await c.call('PATCH', '/api/me', { displayName: 'N'.repeat(101) });
  assert.equal(long.status, 400);
  assert.deepEqual(long.body.details.issues, [{ path: 'displayName', message: 'Use at most 100 characters.' }]);
});

test('changing the password needs the current one, follows the rules, and ends other sessions', async () => {
  const id = await w.addUser('pat@example.com');
  assert.ok(id);
  const c = w.client();
  const other = w.client();
  await signIn(c, 'pat@example.com');
  await signIn(other, 'pat@example.com');
  const wrong = await c.call('POST', '/api/me/password', { current: 'not it at all', next: 'a much better passphrase 7' });
  assert.deepEqual([wrong.status, wrong.body.code], [400, 'INVALID_CREDENTIALS']);
  const weak = await c.call('POST', '/api/me/password', { current: PASSWORD, next: 'short' });
  assert.deepEqual([weak.status, weak.body.code], [400, 'VALIDATION']); // §12.9
  assert.deepEqual(weak.body.details, { issues: [{ path: 'next', message: 'Use at least 12 characters.' }] });
  const good = await c.call('POST', '/api/me/password', { current: PASSWORD, next: 'a much better passphrase 7' });
  assert.deepEqual(good.body.data, {});
  assert.equal((await other.call('GET', '/api/me')).status, 401, 'the other session ended');
  assert.equal((await c.call('GET', '/api/me')).status, 200, 'this one stays');
  assert.equal((await signIn(w.client(), 'pat@example.com', 'a much better passphrase 7')).status, 200);
  assert.ok(w.notified.some((e) => e.kind === 'password_changed' && e.userId === id));
});

test('too many failures for an account answer 429 RATE_LIMITED with Retry-After', async () => {
  await w.addUser('lock@example.com');
  let res;
  for (let i = 0; i < 7; i += 1) res = await signIn(w.client(), 'lock@example.com', 'wrong wrong wrong');
  assert.equal(res.status, 429);
  assert.equal(res.body.code, 'RATE_LIMITED');
  assert.ok(Number(res.headers.get('retry-after')) >= 1);
  const right = await signIn(w.client(), 'lock@example.com');
  assert.equal(right.status, 429, 'locked even with the right password');
});

test('PASSWORD_HASH_BUSY answers 503 with Retry-After', async () => {
  const busy = { ...createPasswordHasher(), verify: async () => { throw new PasswordHashBusyError(); } };
  const b = await openIdentityApp({ hasher: busy });
  try {
    const res = await b.client().call('POST', '/api/auth/sign-in', { email: 'x@example.com', password: PASSWORD });
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'PASSWORD_HASH_BUSY');
    assert.equal(res.headers.get('retry-after'), '5');
  } finally {
    await b.close();
  }
});

test('an unknown email costs one hash, like a wrong password (the dummy hash)', async () => {
  const calls = [];
  const hasher = createPasswordHasher({ argon2Impl: async (p) => { calls.push(p.message.length); return Buffer.alloc(32); } });
  const signIn2 = createSignIn({
    sys: w.t.systemFor('src/identity/sign-in.js'), sessions: w.identity.sessions, throttle: w.identity.throttle, hasher,
  });
  await signIn2.signIn({ email: 'ghost@example.com', password: PASSWORD, ip: '198.51.100.1' });
  assert.equal(calls.length, 1, 'one hash for an unknown email');
  await signIn2.signIn({ email: 'ann@example.com', password: 'wrong wrong wrong', ip: '198.51.100.1' });
  assert.equal(calls.length, 2, 'one hash for a wrong password');
});

test('GET /api/auth/methods says whether passkeys work here, and which sign-in providers are set up', async () => {
  const res = await w.client().call('GET', '/api/auth/methods');
  assert.deepEqual(res.body.data, { passkeys: false, oidc: [] });
  const sso = await openIdentityApp({ extendIdentity: () => ({ oidcProviders: () => ['google', 'microsoft'] }) });
  try {
    assert.deepEqual((await sso.client().call('GET', '/api/auth/methods')).body.data, { passkeys: false, oidc: ['google', 'microsoft'] });
  } finally {
    await sso.close();
  }
});

test('an org that requires SSO: the right password answers 403 SSO_REQUIRED, a wrong one stays INVALID_CREDENTIALS', async () => {
  const sso = await openIdentityApp({ extendIdentity: () => ({ ssoRequiredFor: async () => true }) });
  try {
    await sso.addUser('sso@example.com');
    const c = sso.client();
    const right = await c.call('POST', '/api/auth/sign-in', { email: 'sso@example.com', password: PASSWORD });
    assert.deepEqual([right.status, right.body.code], [403, 'SSO_REQUIRED']);
    assert.equal(c.jar.has('nvr_sid'), false, 'no session');
    const wrong = await c.call('POST', '/api/auth/sign-in', { email: 'sso@example.com', password: 'not the password at all' });
    assert.deepEqual([wrong.status, wrong.body.code], [401, 'INVALID_CREDENTIALS'], 'nothing is told before the password is right');
  } finally {
    await sso.close();
  }
});
