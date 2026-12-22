// OIDC sign-in with Google and Microsoft (spec §10.9, T7.4), against an in-memory provider: authorization
// code with PKCE, state and nonce; linking only for a signed-in, recently confirmed account whose verified
// email matches; sign-in only with a linked identity (then the account's own 2FA, as after a password);
// security.sso; and "not set up" when off.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { makeOrg } from './helpers/tenancy-fixture.js';
import { openInvitationWorld, PUBLIC_URL } from './helpers/invitation-world.js';
import { createMockIdp } from './helpers/mock-oidc.js';
import { readOidcConfig } from '../src/identity/oidc/config.js';
import { createOidc, OidcError } from '../src/identity/oidc/oidc.js';

const env = { NVR_APP_OIDC_GOOGLE_CLIENT_ID: 'nvr-client', NVR_APP_OIDC_GOOGLE_CLIENT_SECRET: 'nvr-secret' };
let w; let t; let acme; let idp; let oidc; let audits;
const sha = (s) => createHash('sha256').update(s, 'utf8').digest();

before(async () => {
  w = await openInvitationWorld();
  t = w.t;
  acme = await makeOrg(t, 'acme-o', { plan: 'enterprise' });
  idp = createMockIdp({ issuer: 'https://accounts.google.com', clientId: 'nvr-client', clientSecret: 'nvr-secret' });
  audits = [];
  oidc = createOidc({ sys: t.systemFor('src/identity/oidc/oidc.js'), config: readOidcConfig(env, PUBLIC_URL),
    sessions: w.sessions, throttle: w.throttle, audit: { write: (e) => { audits.push(e); } }, fetch: idp.fetch });
});
after(() => t.close());

async function refused(fn) {
  try { await fn(); } catch (err) { return err; }
  assert.fail('expected a refusal');
}
const user = (userId, authAt = Date.now()) => ({ kind: 'user', userId, sessionId: null, authAt, amr: ['pwd'] });
let ipN = 0;
const ip = () => `198.51.100.${(ipN += 1) % 250}`;

/** start -> the provider approves as `claims` -> finish, as the browser would carry it. */
async function roundTrip({ intent = 'sign-in', principal, claims }) {
  const started = await oidc.start({ provider: 'google', intent, principal, ip: ip() });
  const query = idp.authorize(started.url, claims);
  return oidc.finish({ provider: 'google', query, bundle: started.bundle, principal, ip: ip(), userAgent: 'test' });
}

test('with nothing configured every route answers "not set up"', async () => {
  const off = createOidc({ sys: t.systemFor('src/identity/oidc/oidc.js'), config: readOidcConfig({}, PUBLIC_URL),
    sessions: w.sessions, throttle: w.throttle });
  assert.deepEqual(off.enabled, []);
  const err = await refused(() => off.start({ provider: 'google', intent: 'sign-in', ip: ip() }));
  assert.ok(err instanceof OidcError);
  assert.equal(err.code, 'OIDC_NOT_SET_UP');
  assert.equal(err.status, 409);
  assert.equal((await refused(() => oidc.start({ provider: 'microsoft', intent: 'sign-in', ip: ip() }))).code, 'OIDC_NOT_SET_UP');
});

test('the authorization request uses PKCE (S256), state and nonce, and the registered redirect', async () => {
  const started = await oidc.start({ provider: 'google', intent: 'sign-in', ip: ip() });
  const u = new URL(started.url);
  assert.equal(u.origin + u.pathname, 'https://accounts.google.com/authorize');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(u.searchParams.get('state'));
  assert.ok(u.searchParams.get('nonce'));
  assert.equal(u.searchParams.get('redirect_uri'), `${PUBLIC_URL}/api/auth/oidc/google/callback`);
  assert.match(u.searchParams.get('scope'), /openid/);
  assert.ok(!started.url.includes('nvr-secret'));
});

test('an identity that is not linked does not sign anyone in', async () => {
  const out = await roundTrip({ claims: { sub: 'g-unknown', email: 'viewer@acme-o.test', email_verified: true } });
  assert.equal(out.status, 'not_linked');
  assert.equal(out.made, undefined);
});

test('linking needs a signed-in, recently confirmed account', async () => {
  assert.equal((await refused(() => oidc.start({ provider: 'google', intent: 'link', ip: ip() }))).code, 'UNAUTHENTICATED');
  const stale = user(acme.viewer, Date.now() - 3600e3);
  assert.equal((await refused(() => oidc.start({ provider: 'google', intent: 'link', principal: stale, ip: ip() }))).code, 'STEP_UP_REQUIRED');
  const support = { ...user(acme.viewer), support: { id: 's1', orgId: acme.org, mode: 'impersonate' } };
  assert.equal((await refused(() => oidc.start({ provider: 'google', intent: 'link', principal: support, ip: ip() }))).code, 'UNAUTHENTICATED');
});

test('linking refuses an unverified or different email, then links the matching verified one', async () => {
  const me = user(acme.viewer);
  const unverified = await roundTrip({ intent: 'link', principal: me, claims: { sub: 'g-viewer', email: 'viewer@acme-o.test', email_verified: false } });
  assert.deepEqual({ status: unverified.status, reason: unverified.reason }, { status: 'link_failed', reason: 'email_unverified' });
  const other = await roundTrip({ intent: 'link', principal: me, claims: { sub: 'g-viewer', email: 'someone@else.test', email_verified: true } });
  assert.equal(other.reason, 'email_mismatch');
  const ok = await roundTrip({ intent: 'link', principal: me, claims: { sub: 'g-viewer', email: 'VIEWER@acme-o.test', email_verified: true } });
  assert.equal(ok.status, 'linked');
  assert.deepEqual((await oidc.identities(acme.viewer)).map((i) => i.provider), ['google']);
  const again = await roundTrip({ intent: 'link', principal: user(acme.operator), claims: { sub: 'g-viewer', email: 'operator@acme-o.test', email_verified: true } });
  assert.equal(again.reason, 'taken');
  assert.equal(audits.some((a) => a.action === 'auth.sso_linked'), true);
});

test('a linked identity signs in with amr oidc', async () => {
  const out = await roundTrip({ claims: { sub: 'g-viewer', email: 'viewer@acme-o.test', email_verified: true } });
  assert.equal(out.status, 'done');
  assert.equal(out.made.session.kind, 'user');
  assert.deepEqual([...out.made.session.amr], ['oidc']);
  const { rows: [s] } = await t.admin.query('select user_id from app.sessions where token_hash = $1', [sha(out.made.token)]);
  assert.equal(s.user_id, acme.viewer);
});

test('an account with an authenticator app still answers its second factor', async () => {
  await roundTrip({ intent: 'link', principal: user(acme.admin), claims: { sub: 'g-admin', email: 'admin@acme-o.test', email_verified: true } });
  await t.admin.query(`insert into app.totp_credentials (user_id, secret_ciphertext, confirmed_at) values ($1, '\\x00', now())`, [acme.admin]);
  const out = await roundTrip({ claims: { sub: 'g-admin', email: 'admin@acme-o.test', email_verified: true } });
  assert.equal(out.status, 'mfa');
  assert.deepEqual(out.methods, ['totp']);
  const { rows } = await t.admin.query("select 1 from app.auth_challenges where kind = 'mfa_pending' and token_hash = $1", [sha(out.mfaToken)]);
  assert.equal(rows.length, 1);
});

test('in an org that requires 2FA, someone with none gets a setup session', async () => {
  await t.admin.query(`update app.orgs set security = security || '{"require2fa": true}' where id = $1`, [acme.org]);
  try {
    await roundTrip({ intent: 'link', principal: user(acme.operator), claims: { sub: 'g-op', email: 'operator@acme-o.test', email_verified: true } });
    const out = await roundTrip({ claims: { sub: 'g-op', email: 'operator@acme-o.test', email_verified: true } });
    assert.equal(out.status, 'mfa_setup');
    assert.equal(out.made.session.kind, 'setup');
  } finally {
    await t.admin.query(`update app.orgs set security = security - 'require2fa' where id = $1`, [acme.org]);
  }
});

test('a wrong or missing state, another provider\'s bundle, or a replayed code fail', async () => {
  const a = await oidc.start({ provider: 'google', intent: 'sign-in', ip: ip() });
  const b = await oidc.start({ provider: 'google', intent: 'sign-in', ip: ip() });
  const claims = { sub: 'g-viewer', email: 'viewer@acme-o.test', email_verified: true };
  const qa = idp.authorize(a.url, claims);
  assert.equal((await oidc.finish({ provider: 'google', query: qa, bundle: b.bundle, ip: ip() })).status, 'failed');
  assert.equal((await oidc.finish({ provider: 'google', query: qa, bundle: null, ip: ip() })).status, 'failed');
  assert.equal((await oidc.finish({ provider: 'google', query: qa, bundle: 'garbage', ip: ip() })).status, 'failed');
  const c = await oidc.start({ provider: 'google', intent: 'sign-in', ip: ip() });
  const qc = idp.authorize(c.url, claims);
  assert.equal((await oidc.finish({ provider: 'google', query: qc, bundle: c.bundle, ip: ip() })).status, 'done');
  assert.equal((await oidc.finish({ provider: 'google', query: qc, bundle: c.bundle, ip: ip() })).status, 'failed');
  const err = new URLSearchParams({ error: 'access_denied', state: new URL(c.url).searchParams.get('state') });
  assert.equal((await oidc.finish({ provider: 'google', query: err, bundle: c.bundle, ip: ip() })).status, 'failed');
});

test('unlink removes the identity; it then signs no one in', async () => {
  assert.equal(await oidc.unlink(acme.viewer, 'google'), true);
  assert.equal(await oidc.unlink(acme.viewer, 'google'), false);
  const out = await roundTrip({ claims: { sub: 'g-viewer', email: 'viewer@acme-o.test', email_verified: true } });
  assert.equal(out.status, 'not_linked');
});

test('security.sso: required only where the org turned it on and its plan includes it', async () => {
  assert.deepEqual(await oidc.ssoRequiredFor(acme.viewer), { required: false });
  await t.admin.query(`update app.orgs set security = security || '{"sso": true}' where id = $1`, [acme.org]);
  assert.deepEqual(await oidc.ssoRequiredFor(acme.viewer), { required: true, providers: ['google'] });
  const biz = await makeOrg(t, 'biz-o', { plan: 'business' });
  await t.admin.query(`update app.orgs set security = security || '{"sso": true}' where id = $1`, [biz.org]);
  assert.deepEqual(await oidc.ssoRequiredFor(biz.viewer), { required: false });
});

test('security.sso: never required while no provider is set up (nobody is locked out)', async () => {
  await t.admin.query(`update app.orgs set security = security || '{"sso": true}' where id = $1`, [acme.org]);
  const off = createOidc({ sys: t.systemFor('src/identity/oidc/oidc.js'), config: readOidcConfig({}, PUBLIC_URL),
    sessions: w.sessions, throttle: w.throttle });
  assert.deepEqual(await off.ssoRequiredFor(acme.viewer), { required: false });
  assert.deepEqual(await oidc.ssoRequiredFor(acme.viewer), { required: true, providers: ['google'] });
});
