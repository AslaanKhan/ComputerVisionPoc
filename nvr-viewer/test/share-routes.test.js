// The guest link routes (spec §9.8, §12.3): access declarations and the :org check, /s/:token's
// redirect with the guest cookie, the password page and its JSON post, refusal pages, and the guest
// principal source context.js takes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { makeOrg, actorFor } from './helpers/tenancy-fixture.js';
import { openInvitationWorld, FAST_HASHER, PUBLIC_URL } from './helpers/invitation-world.js';
import { callRoute } from './helpers/route-call.js';
import { createShareLinks } from '../src/tenancy/share-links.js';
import { shareRoutes, createGuestCookies, guestSource } from '../src/web/share-routes.js';
import { cookieSettings, createCookieJar } from '../src/identity/cookies.js';

let w; let t; let acme; let links; let routes; let context;
const settings = cookieSettings();
const guestCookies = createGuestCookies(settings);
const sessionCookies = createCookieJar(settings);

before(async () => {
  w = await openInvitationWorld();
  t = w.t;
  acme = await makeOrg(t, 'acme-sr');
  links = createShareLinks({ db: t.db, sys: t.systemFor('src/tenancy/share-links.js'), publicUrl: PUBLIC_URL,
    throttle: w.throttle, hasher: FAST_HASHER });
  routes = shareRoutes({ shareLinks: links, guestCookies, publicUrl: PUBLIC_URL });
  const a = await actorFor(t, acme.org, acme.admin, { now: Date.now() });
  context = { principal: a.principal, snap: a.snapshot, policyCtx: a.ctx, ip: '203.0.113.8' };
});
after(() => t.close());

/** A response double that keeps raw text (HTML pages and redirects). */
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
async function openRaw(token, ip) {
  const route = routes.find((r) => r.method === 'GET' && r.pattern.test(`/s/${token}`));
  const res = rawRes();
  const req = Object.assign(Readable.from([]), { method: 'GET', headers: {} });
  await route.handler({ req, res, params: route.pattern.exec(`/s/${token}`).groups, url: new URL(`http://x/s/${token}`), context: { ip } });
  return res;
}
const newLink = async (extra = {}) => {
  const res = await callRoute(routes, 'POST', `/api/orgs/${acme.org}/share-links`, { context,
    body: { resource: { type: 'camera', id: acme.cameras[0] }, permissions: ['live.view'], validUntil: new Date(Date.now() + 86400e3).toISOString(), ...extra } });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  return { ...res.body.data, token: res.body.data.url.split('/s/')[1] };
};

test('the management routes need shareLinks.manage on the org; /s/:token is public', () => {
  const find = (m, p) => routes.find((r) => r.method === m && r.pattern.test(p));
  assert.equal(find('GET', `/api/orgs/${acme.org}/share-links`).access.perm, 'shareLinks.manage');
  assert.equal(find('POST', `/api/orgs/${acme.org}/share-links`).access.perm, 'shareLinks.manage');
  assert.equal(find('DELETE', `/api/orgs/${acme.org}/share-links/x`).access.perm, 'shareLinks.manage');
  assert.equal(find('GET', '/s/abc').access.public, true);
  assert.equal(find('POST', '/s/abc').access.public, true);
});

test('create, list and delete through the API; another org in the path is 404', async () => {
  const made = await newLink();
  assert.ok(made.url.startsWith(`${PUBLIC_URL}/s/`));
  const list = await callRoute(routes, 'GET', `/api/orgs/${acme.org}/share-links`, { context });
  assert.ok(list.body.data.some((l) => l.id === made.id));
  const gone = await callRoute(routes, 'DELETE', `/api/orgs/${acme.org}/share-links/${made.id}`, { context });
  assert.equal(gone.statusCode, 204);
  const other = await makeOrg(t, 'other-sr');
  assert.equal((await callRoute(routes, 'GET', `/api/orgs/${other.org}/share-links`, { context })).statusCode, 404);
  const bad = await callRoute(routes, 'POST', `/api/orgs/${acme.org}/share-links`, { context, body: { resource: { type: 'camera', id: acme.cameras[0] } } });
  assert.equal(bad.statusCode, 400);
});

test('/s/:token sets the guest cookie and redirects to the guest view; the source then gives the guest', async () => {
  const made = await newLink();
  const res = await openRaw(made.token, '198.51.100.31');
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, `${PUBLIC_URL}/#/guest`);
  // The token leaves the address bar at once and is never sent on as a Referer (spec §12.3).
  assert.ok(!res.headers.location.includes(made.token));
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
  assert.equal(res.headers['cache-control'], 'no-store');
  const cookie = [res.headers['set-cookie']].flat().find((c) => c.startsWith(`${guestCookies.name}=`));
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  const value = cookie.split(';')[0].split('=')[1];
  const source = guestSource({ shareLinks: links, guestCookies, sessionCookies });
  const found = await source({ headers: { cookie: `${guestCookies.name}=${value}` } });
  assert.equal(found.principal.kind, 'guest');
  assert.equal(found.orgId, acme.org);
  // A user session cookie wins: the guest source steps aside.
  assert.equal(await source({ headers: { cookie: `${guestCookies.name}=${value}; ${settings.names.session}=${'B'.repeat(43)}` } }), null);
  assert.equal(await source({ headers: {} }), null);
});

test('a password link shows the password page (strict CSP), and the JSON post opens it', async () => {
  const made = await newLink({ password: 'open sesame' });
  const page = await openRaw(made.token, '198.51.100.32');
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.match(page.headers['content-security-policy'], /default-src 'none'; script-src 'nonce-/);
  assert.ok(page.text.includes('type="password"'));
  assert.ok(!page.text.includes(made.token));
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.match(page.text, /location\.replace\(/, 'the /s/<token> entry is replaced in the history once the password is right');
  const wrong = await callRoute(routes, 'POST', `/s/${made.token}`, { body: { password: 'nope' }, context: { ip: '198.51.100.32' } });
  assert.equal(wrong.statusCode, 401);
  assert.equal(wrong.body.code, 'BAD_PASSWORD');
  const right = await callRoute(routes, 'POST', `/s/${made.token}`, { body: { password: 'open sesame' }, context: { ip: '198.51.100.32' } });
  assert.equal(right.statusCode, 200);
  assert.equal(right.body.data.next, `${PUBLIC_URL}/#/guest`);
  assert.ok([right.headers['set-cookie']].flat().some((c) => c.startsWith(`${guestCookies.name}=`)));
});

test('an unknown or withdrawn link shows a plain page with 404', async () => {
  const res = await openRaw('A'.repeat(43), '198.51.100.33');
  assert.equal(res.statusCode, 404);
  assert.ok(res.text.includes('expired or was withdrawn'));
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
  assert.equal(res.headers['set-cookie'], undefined);
});
