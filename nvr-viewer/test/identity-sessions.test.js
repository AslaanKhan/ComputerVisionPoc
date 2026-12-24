// T2.1 sessions (spec §10.6) on PGlite: create, look up by hash, idle and absolute expiry,
// security_version, rotate, revoke one or all; and the cookie helpers.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './helpers/test-db.js';
import { seedUser, seedOrg, seedMembership, ownerRole, seedCatalogue } from './helpers/db-seed.js';
import {
  createSessions, hashToken, newToken, IDLE_MS, ABSOLUTE_MS, STAFF_IDLE_MS, STAFF_ABSOLUTE_MS, TOUCH_EVERY_MS,
} from '../src/identity/sessions.js';
import {
  cookieSettings, createCookieJar, parseCookies, readCookieSettings, setCookies, MFA_COOKIE_SECONDS,
} from '../src/identity/cookies.js';

const T0 = Date.parse('2026-12-22T10:00:00Z');
let t; let clock; let sessions; let ann; let bob; let staff;

before(async () => {
  t = await openTestDb();
  await seedCatalogue(t.admin);
  ann = await seedUser(t.admin, 'ann@example.com');
  bob = await seedUser(t.admin, 'bob@example.com');
  staff = await seedUser(t.admin, 'staff@example.com');
  await t.admin.query('update app.users set is_platform_staff = true where id = $1', [staff]);
  clock = T0;
  sessions = createSessions({ sys: t.systemFor('src/identity/sessions.js'), now: () => clock });
});
after(() => t.close());

const fresh = (userId = ann, extra = {}) => sessions.create({ userId, amr: ['pwd'], ip: '203.0.113.7', userAgent: 'Test/1', ...extra });

test('a new session stores only the hash of a 32-byte token, and is found by it', async () => {
  clock = T0;
  const { token, session } = await fresh();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const stored = (await t.admin.query('select token_hash from app.sessions where id = $1', [session.id])).rows[0].token_hash;
  assert.deepEqual(Buffer.from(stored), hashToken(token));
  const raw = (await t.admin.query('select count(*)::int n from app.sessions where position($1::bytea in token_hash) > 0',
    [Buffer.from(token)])).rows[0].n;
  assert.equal(raw, 0, 'the token itself is never stored');
  const found = await sessions.lookup(token);
  assert.equal(found.id, session.id);
  assert.equal(found.userId, ann);
  assert.deepEqual(found.amr, ['pwd']);
  assert.equal(found.authAt, T0);
  assert.equal(found.absoluteExpiresAt, T0 + ABSOLUTE_MS);
  assert.equal(found.idleExpiresAt, T0 + IDLE_MS);
});

test('unknown, malformed or missing tokens find nothing', async () => {
  assert.equal(await sessions.lookup(newToken()), null);
  assert.equal(await sessions.lookup('short'), null);
  assert.equal(await sessions.lookup(null), null);
  assert.equal(await sessions.lookup(`${newToken()}'--`), null);
});

test('idle expiry: unused for the idle window ends it; use within it pushes it forward (at most once a minute)', async () => {
  clock = T0;
  const { token, session } = await fresh();
  clock = T0 + TOUCH_EVERY_MS - 1;
  assert.equal((await sessions.lookup(token)).idleExpiresAt, T0 + IDLE_MS, 'not written within the minute');
  clock = T0 + IDLE_MS - 1000;
  const touched = await sessions.lookup(token);
  assert.equal(touched.idleExpiresAt, clock + IDLE_MS);
  assert.equal(touched.lastSeenAt, clock);
  clock += IDLE_MS;
  assert.equal(await sessions.lookup(token), null, 'idle too long');
  assert.ok(session.id);
});

test('absolute expiry ends a session however busy it is', async () => {
  clock = T0;
  const { token } = await fresh();
  for (let at = T0; at < T0 + ABSOLUTE_MS; at += IDLE_MS / 2) {
    clock = at;
    assert.ok(await sessions.lookup(token), `alive at day ${(at - T0) / 86400e3}`);
  }
  clock = T0 + ABSOLUTE_MS;
  assert.equal(await sessions.lookup(token), null);

  clock = T0;
  const s = await fresh(staff);
  assert.equal(s.session.absoluteExpiresAt, T0 + STAFF_ABSOLUTE_MS);
  for (let at = T0; at < T0 + STAFF_ABSOLUTE_MS; at += STAFF_IDLE_MS / 2) {
    clock = at;
    assert.ok(await sessions.lookup(s.token), `staff alive at day ${(at - T0) / 86400e3}`);
  }
  clock = T0 + STAFF_ABSOLUTE_MS;
  assert.equal(await sessions.lookup(s.token), null);
});

test('people stay signed in for 30 days without use and 90 in all; platform staff 7 and 30', async () => {
  assert.deepEqual([IDLE_MS, ABSOLUTE_MS, STAFF_IDLE_MS, STAFF_ABSOLUTE_MS].map((v) => v / 86400e3), [30, 90, 7, 30]);
  clock = T0;
  const s = await fresh(staff);
  assert.equal(s.session.idleExpiresAt, T0 + STAFF_IDLE_MS);
  clock = T0 + STAFF_IDLE_MS - 1000;
  assert.equal((await sessions.lookup(s.token)).idleExpiresAt, clock + STAFF_IDLE_MS, 'use pushes it on by the staff limit');
  clock += STAFF_IDLE_MS;
  assert.equal(await sessions.lookup(s.token), null, 'a week without use');
});

test('an org may shorten the idle time (security.sessionIdleHours)', async () => {
  clock = T0;
  const org = await seedOrg(t.admin, { slug: 'short-idle' });
  const carl = await seedUser(t.admin, 'carl@example.com');
  await seedMembership(t.admin, org, carl, await ownerRole(t.admin));
  await t.admin.query(`update app.orgs set security = '{"sessionIdleHours": 2}' where id = $1`, [org]);
  const { token, session } = await fresh(carl);
  assert.equal(session.idleExpiresAt, T0 + 2 * 3600e3);
  clock = T0 + 2 * 3600e3;
  assert.equal(await sessions.lookup(token), null);

  clock = T0;
  await t.admin.query(`update app.orgs set security = '{"sessionIdleHours": 480}' where id = $1`, [org]);
  assert.equal((await fresh(carl)).session.idleExpiresAt, T0 + 20 * 86400e3, 'longer than a week counts too');
});

test('rotate gives a new token for the same session; the old one stops working', async () => {
  clock = T0;
  const { token, session } = await fresh();
  clock = T0 + 5000;
  const rotated = await sessions.rotate(session.id, { amr: ['pwd', 'otp'], authAt: true });
  assert.notEqual(rotated.token, token);
  assert.equal(rotated.session.id, session.id);
  assert.equal(await sessions.lookup(token), null);
  const found = await sessions.lookup(rotated.token);
  assert.deepEqual(found.amr, ['pwd', 'otp']);
  assert.equal(found.authAt, T0 + 5000);
});

test('revoke ends one session; with a user id, only that user\'s', async () => {
  clock = T0;
  const a = await fresh();
  const b = await fresh(bob);
  assert.equal(await sessions.revoke(a.session.id, { userId: bob }), false, 'not bob\'s to end');
  assert.ok(await sessions.lookup(a.token));
  assert.equal(await sessions.revoke(a.session.id, { userId: ann }), true);
  assert.equal(await sessions.lookup(a.token), null);
  assert.equal(await sessions.revoke(a.session.id), false, 'already revoked');
  assert.ok(await sessions.lookup(b.token), 'bob untouched');
  const row = (await t.admin.query('select revoked_reason from app.sessions where id = $1', [a.session.id])).rows[0];
  assert.equal(row.revoked_reason, 'signed_out');
});

test('endOthers bumps security_version: every other session ends, the kept one lives on', async () => {
  clock = T0;
  const keep = await fresh();
  const other = await fresh();
  const bobs = await fresh(bob);
  const before = Number((await t.admin.query('select security_version from app.users where id = $1', [ann])).rows[0].security_version);
  const version = await sessions.endOthers(ann, { keepSessionId: keep.session.id });
  assert.equal(version, before + 1);
  assert.equal(await sessions.lookup(other.token), null);
  assert.equal((await sessions.lookup(keep.token)).securityVersion, version);
  assert.ok(await sessions.lookup(bobs.token));
  await sessions.endOthers(ann);
  assert.equal(await sessions.lookup(keep.token), null, 'without a kept session, all end');
});

test('a security_version bump made elsewhere ends the session; so does a disabled user', async () => {
  clock = T0;
  const s = await fresh(bob);
  await t.admin.query('update app.users set security_version = security_version + 1 where id = $1', [bob]);
  assert.equal(await sessions.lookup(s.token), null);
  const s2 = await fresh(bob);
  await t.admin.query("update app.users set status = 'disabled' where id = $1", [bob]);
  assert.equal(await sessions.lookup(s2.token), null);
  await t.admin.query("update app.users set status = 'active' where id = $1", [bob]);
  await assert.rejects(() => fresh(bob, { amr: [] }), /amr/);
});

test('markStepUp sets the auth time and the step-up\'s own methods', async () => {
  clock = T0;
  const s = await sessions.create({ userId: ann, amr: ['webauthn'] });
  clock = T0 + 60e3;
  assert.equal(await sessions.markStepUp(s.session.id, ['pwd', 'otp']), T0 + 60e3);
  const found = await sessions.lookup(s.token);
  assert.deepEqual(found.amr, ['pwd', 'otp'], 'an old passkey sign-in does not count for this step-up');
  assert.equal(found.authAt, T0 + 60e3);
});

test('the device list shows live sessions only, never a token hash', async () => {
  clock = T0;
  const dan = await seedUser(t.admin, 'dan@example.com');
  const a = await fresh(dan);
  const b = await fresh(dan, { ip: '2001:db8::5', userAgent: 'x'.repeat(400) });
  await sessions.revoke(a.session.id);
  const list = await sessions.listForUser(dan);
  assert.deepEqual(list.map((s) => s.id), [b.session.id]);
  assert.equal(list[0].ip, '2001:db8::5');
  assert.equal(list[0].userAgent.length, 300);
  assert.deepEqual(Object.keys(list[0]).sort(), ['createdAt', 'id', 'ip', 'lastSeenAt', 'userAgent']);
});

test('cookies: __Host- names, flags, and the plain fallback behind config', () => {
  const jar = createCookieJar(cookieSettings());
  const token = newToken();
  assert.equal(jar.session(token, 3600), `__Host-nvr_sid=${token}; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax; Secure`);
  assert.equal(jar.mfa(token), `__Host-nvr_mfa=${token}; Path=/; Max-Age=${MFA_COOKIE_SECONDS}; HttpOnly; SameSite=Strict; Secure`);
  assert.match(jar.clearSession(), /^__Host-nvr_sid=; Path=\/; Max-Age=0;/);
  assert.doesNotMatch(jar.session(token, 1), /Domain/i);
  assert.equal(jar.sessionToken({ headers: { cookie: `a=b; __Host-nvr_sid=${token}` } }), token);
  assert.equal(jar.sessionToken({ headers: { cookie: '__Host-nvr_sid=not-a-token' } }), null);
  assert.equal(jar.sessionToken({ headers: {} }), null);

  assert.deepEqual(readCookieSettings({ NVR_APP_PUBLIC_URL: 'https://3.110.37.141/nvr' }).names, { session: '__Host-nvr_sid', mfa: '__Host-nvr_mfa' });
  const plain = readCookieSettings({ NVR_APP_PUBLIC_URL: 'https://3.110.37.141/nvr', NVR_APP_COOKIE_PREFIX: 'none' });
  assert.deepEqual(plain, { secure: true, names: { session: 'nvr_sid', mfa: 'nvr_mfa' } });
  const local = readCookieSettings({ NVR_APP_PUBLIC_URL: 'http://127.0.0.1:8080' });
  assert.deepEqual(local, { secure: false, names: { session: 'nvr_sid', mfa: 'nvr_mfa' } });
  assert.doesNotMatch(createCookieJar(local).session(token, 1), /Secure/);
  assert.throws(() => readCookieSettings({ NVR_APP_PUBLIC_URL: 'http://3.110.37.141' }), /https/);
  assert.throws(() => readCookieSettings({ NVR_APP_COOKIE_PREFIX: 'secure' }), /NVR_APP_COOKIE_PREFIX/);
});

test('cookie parsing keeps the first of a repeated name, and Set-Cookie values add up', () => {
  assert.equal(parseCookies('x=1; x=2; y=3').get('x'), '1');
  assert.equal(parseCookies('garbage; =v').size, 0);
  const headers = new Map();
  const res = { getHeader: (k) => headers.get(k), setHeader: (k, v) => headers.set(k, v) };
  setCookies(res, 'a=1');
  setCookies(res, 'b=2', 'c=3');
  assert.deepEqual(headers.get('Set-Cookie'), ['a=1', 'b=2', 'c=3']);
});
