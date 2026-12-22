// The OIDC routes (spec §10.9, T7.4): "not set up" when off; start redirects to the provider with the
// round-trip cookie; the callback signs in (session cookie) or links, and always lands on a page of the
// app; the account's linked identities can be listed and removed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { makeOrg } from './helpers/tenancy-fixture.js';
import { openInvitationWorld, PUBLIC_URL } from './helpers/invitation-world.js';
import { createMockIdp } from './helpers/mock-oidc.js';
import { callRoute } from './helpers/route-call.js';
import { readOidcConfig } from '../src/identity/oidc/config.js';
import { createOidc } from '../src/identity/oidc/oidc.js';
import { authOidcRoutes } from '../src/web/auth-oidc-routes.js';
import { cookieSettings, createCookieJar } from '../src/identity/cookies.js';
import { PUBLIC, SIGNED_IN_SELF } from '../src/web/access-constants.js';

const env = { NVR_APP_OIDC_GOOGLE_CLIENT_ID: 'nvr-client', NVR_APP_OIDC_GOOGLE_CLIENT_SECRET: 'nvr-secret' };
const settings = cookieSettings();
const cookies = createCookieJar(settings);
let w; let t; let acme; let idp; let routes; let offRoutes;

before(async () => {
  w = await openInvitationWorld();
  t = w.t;
  acme = await makeOrg(t, 'acme-or');
  idp = createMockIdp({ issuer: 'https://accounts.google.com', clientId: 'nvr-client', clientSecret: 'nvr-secret' });
  const make = (config) => createOidc({ sys: t.systemFor('src/identity/oidc/oidc.js'), config, sessions: w.sessions,
    throttle: w.throttle, fetch: idp.fetch });
  routes = authOidcRoutes({ oidc: make(readOidcConfig(env, PUBLIC_URL)), sessions: w.sessions, cookies, cookieSettings: settings, publicUrl: PUBLIC_URL });
  offRoutes = authOidcRoutes({ oidc: make(readOidcConfig({}, PUBLIC_URL)), sessions: w.sessions, cookies, cookieSettings: settings, publicUrl: PUBLIC_URL });
});
after(() => t.close());

function rawRes() {
  const headers = {};
  return {
    statusCode: 0, headers, text: '', headersSent: false,
    setHeader(n, v) { headers[n.toLowerCase()] = v; },
    getHeader(n) { return headers[n.toLowerCase()]; },
    writeHead(s, more = {}) { this.statusCode = s; this.headersSent = true; for (const [k, v] of Object.entries(more)) headers[k.toLowerCase()] = v; },
    end(text = '') { this.text = String(text); },
  };
}
/** A GET as the browser makes it (redirects are not followed). */
async function get(rs, path, { cookie = '', context = {} } = {}) {
  const url = new URL(`http://localhost${path}`);
  const route = rs.find((r) => r.method === 'GET' && r.pattern.test(url.pathname));
  const res = rawRes();
  const req = Object.assign(Readable.from([]), { method: 'GET', headers: { cookie } });
  await route.handler({ req, res, params: route.pattern.exec(url.pathname).groups ?? {}, url,
    context: { ip: '203.0.113.70', now: Date.now(), principal: { kind: 'anonymous' }, ...context } });
  return res;
}
const setCookie = (res, name) => [res.headers['set-cookie'] ?? []].flat().find((c) => c.startsWith(`${name}=`));
const valueOf = (c) => c.split(';')[0].slice(c.indexOf('=') + 1);
const user = (userId) => ({ kind: 'user', userId, sessionId: null, authAt: Date.now(), amr: ['pwd'] });

/** start -> provider -> callback, carrying the round-trip cookie. */
async function roundTrip({ claims, intent = 'sign-in', context = {} }) {
  const started = await get(routes, `/api/auth/oidc/google/start?intent=${intent}`, { context });
  assert.equal(started.statusCode, 302, started.text);
  const trip = setCookie(started, settings.names.session.replace('nvr_sid', 'nvr_oidc'));
  const query = idp.authorize(started.headers.location, claims);
  return get(routes, `/api/auth/oidc/google/callback?${query}`, { cookie: `${trip.split(';')[0]}`, context });
}

test('the routes: providers and start/callback are public; the account routes need a sign-in', () => {
  const find = (m, p) => routes.find((r) => r.method === m && r.pattern.test(p));
  assert.equal(find('GET', '/api/auth/oidc').access, PUBLIC);
  assert.equal(find('GET', '/api/auth/oidc/google/start').access, PUBLIC);
  assert.equal(find('GET', '/api/auth/oidc/google/callback').access, PUBLIC);
  assert.equal(find('GET', '/api/me/oidc').access, SIGNED_IN_SELF);
  assert.deepEqual(find('DELETE', '/api/me/oidc/google').access, { ...SIGNED_IN_SELF, selfAudit: true }, 'oidc.unlink writes its own row');
});

test('off: the providers list is empty and start answers 409 OIDC_NOT_SET_UP', async () => {
  const list = await callRoute(offRoutes, 'GET', '/api/auth/oidc');
  assert.deepEqual(list.body.data, { providers: [] });
  const res = await get(offRoutes, '/api/auth/oidc/google/start');
  assert.equal(res.statusCode, 409);
  const body = JSON.parse(res.text);
  assert.equal(body.code, 'OIDC_NOT_SET_UP');
  assert.match(body.error, /not set up/);
});

test('on: start redirects to the provider and sets the short-lived round-trip cookie', async () => {
  assert.deepEqual((await callRoute(routes, 'GET', '/api/auth/oidc')).body.data, { providers: ['google'] });
  const res = await get(routes, '/api/auth/oidc/google/start');
  assert.equal(res.statusCode, 302);
  assert.ok(res.headers.location.startsWith('https://accounts.google.com/authorize?'));
  const trip = setCookie(res, '__Host-nvr_oidc');
  assert.match(trip, /HttpOnly/);
  assert.match(trip, /SameSite=Lax/);
  assert.match(trip, /Max-Age=600/);
  assert.equal((await get(routes, '/api/auth/oidc/google/start?intent=link')).statusCode, 401);
});

test('link then sign in: the callback lands on the account page, then signs in with the session cookie', async () => {
  const claims = { sub: 'g-or-viewer', email: 'viewer@acme-or.test', email_verified: true };
  const linked = await roundTrip({ claims, intent: 'link', context: { principal: user(acme.viewer) } });
  assert.equal(linked.statusCode, 302);
  assert.equal(linked.headers.location, `${PUBLIC_URL}/#/account?sso=linked`);
  const signedIn = await roundTrip({ claims });
  assert.equal(signedIn.headers.location, `${PUBLIC_URL}/#/`);
  assert.ok(setCookie(signedIn, cookies.names.session));
  const sid = valueOf(setCookie(signedIn, cookies.names.session));
  assert.equal((await w.sessions.lookup(sid)).userId, acme.viewer);
  const items = await callRoute(routes, 'GET', '/api/me/oidc', { context: { principal: user(acme.viewer) } });
  assert.deepEqual(items.body.data.items.map((i) => i.provider), ['google']);
  const gone = await callRoute(routes, 'DELETE', '/api/me/oidc/google', { context: { principal: user(acme.viewer) } });
  assert.equal(gone.statusCode, 204);
});

test('an unlinked identity or a broken round trip lands on the sign-in page with the reason', async () => {
  const unknown = await roundTrip({ claims: { sub: 'g-nobody', email: 'x@y.test', email_verified: true } });
  assert.equal(unknown.headers.location, `${PUBLIC_URL}/#/sign-in?sso=not_linked`);
  assert.equal(setCookie(unknown, cookies.names.session), undefined);
  const noCookie = await get(routes, '/api/auth/oidc/google/callback?code=x&state=y');
  assert.equal(noCookie.headers.location, `${PUBLIC_URL}/#/sign-in?sso=failed`);
  // A refusal thrown by the service is a page too, never a JSON error in the browser's address bar.
  const offline = await get(routes, '/api/auth/oidc/microsoft/callback?code=x&state=y');
  assert.equal(offline.statusCode, 302);
  assert.equal(offline.headers.location, `${PUBLIC_URL}/#/sign-in?sso=not_set_up`);
});

test('a second step after the provider: the sign-in page is told which methods the account has', async () => {
  const oidc = { enabled: ['google'], finish: async () => ({ status: 'mfa', mfaToken: 'mfa-token-for-the-test', methods: ['totp', 'recovery', 'passkey'] }) };
  const rs = authOidcRoutes({ oidc, sessions: w.sessions, cookies, cookieSettings: settings, publicUrl: PUBLIC_URL });
  const res = await get(rs, '/api/auth/oidc/google/callback?code=x&state=y');
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, `${PUBLIC_URL}/#/sign-in?sso=mfa&methods=totp,recovery,passkey`);
  assert.ok(setCookie(res, cookies.names.mfa), 'the challenge cookie');
});
