// (Identity lane A.) A small HTTP server with the identity routes on a PGlite test database, for the identity tests: the
// real routes, access layer and request contexts (as app.js wires them), plus a few probe routes that
// need a sensitive or passkey-only permission. Never a real recorder; loopback only.
import http from 'node:http';
import { once } from 'node:events';
import { openTestDb } from './test-db.js';
import { randomBytes, createSecretKey } from 'node:crypto';
import { seedUser, seedOrg, seedMembership, ownerRole } from './db-seed.js';
import { createOrgKeys } from '../../src/crypto/org-keys.js';
import { createIdentity } from '../../src/identity/index.js';
import { createPasswordHasher } from '../../src/identity/passwords.js';
import { cookieSettings } from '../../src/identity/cookies.js';
import { identityRoutes } from '../../src/web/identity-routes.js';
import { guardRoutes } from '../../src/web/access.js';
import { createRequestContexts } from '../../src/web/context.js';
import { createRouter, fail, ok, BodyError } from '../../src/web/http-utils.js';
import { checkRequest } from '../../src/web/guard.js';
import { SIGNED_IN } from '../../src/web/access-constants.js';
import { currentScope } from '../../src/web/request-scope.js';
import { ORG, PLATFORM } from '../../src/web/resolvers.js';
import { syncCatalogue } from '../../src/policy/sync.js';
import { loadSnapshot, fetchVersions } from '../../src/policy/snapshot.js';
import { createSnapshotCache } from '../../src/policy/cache.js';
import { totpCodeAt } from '../../src/identity/totp.js';

export const PASSWORD = 'correct horse battery staple 42';

/** Probes (signed-in, a read, a sensitive write, a passkey-only one). What a handler sees: the principal's kind, the org, and the database scope (from the context and the async store). */
const seen = ({ res, context }) => ok(res, {
  kind: context.principal.kind, org: context.snap?.org.id ?? null, scope: context.scope, stored: currentScope()?.scope ?? null,
});
const PROBES = [
  { method: 'GET', pattern: /^\/api\/probe\/signed-in$/, access: SIGNED_IN, handler: seen },
  { method: 'GET', pattern: /^\/api\/probe\/read$/, access: { perm: 'recorders.read', resource: ORG }, handler: seen },
  { method: 'POST', pattern: /^\/api\/probe\/sensitive$/, access: { perm: 'org.settings', resource: ORG }, handler: seen },
  { method: 'POST', pattern: /^\/api\/probe\/kill-switch$/, access: { perm: 'platform.killSwitch', resource: PLATFORM }, handler: ({ res }) => ok(res, { done: true }) },
];

/**
 * The policy cache is always wired (context.js judges every user with the real can()).
 * @param {{ now?: () => number, totpForPasskey?: boolean, hasher?: object, logger?: object, extendIdentity?: (core: object) => object,
 *   extraRoutes?: (world: { t: object, identity: object, orgKeys: object }) => object[] }} [opts]
 *   extraRoutes: more routes behind the same access layer (the org management routes' tests)
 */
export async function openIdentityApp({ now = Date.now, totpForPasskey = true, hasher = createPasswordHasher(), extendIdentity, sources = [], extraRoutes } = {}) {
  const t = await openTestDb();
  const sys = t.systemFor('src/policy/snapshot.js');
  await t.systemFor('src/server.js').system('policy-load', (q) => syncCatalogue(q));
  const policy = { cache: createSnapshotCache({ load: (input) => loadSnapshot(sys, input), fetchVersions: (ids, user) => fetchVersions(sys, ids, user), clock: now }) };
  // The platform org and its data key: TOTP secrets are encrypted with it.
  const platformOrg = await seedOrg(t.admin, { slug: 'platform', kind: 'platform', plan: 'internal' });
  const orgKeys = createOrgKeys({ db: t.systemFor('src/crypto/org-keys.js'), masterKey: { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) } });
  await t.db.system('bootstrap', (q) => orgKeys.createForOrg(q, platformOrg));
  const systems = {
    sessions: t.systemFor('src/identity/sessions.js'), signIn: t.systemFor('src/identity/sign-in.js'),
    account: t.systemFor('src/identity/account.js'), throttle: t.systemFor('src/identity/throttle.js'),
    mfa: t.systemFor('src/identity/mfa.js'), stepUp: t.systemFor('src/identity/step-up.js'),
    crypto: t.systemFor('src/crypto/org-keys.js'),
  };
  const notified = [];
  const audited = [];
  const identity = createIdentity({
    systems, orgKeys, cookieSettings: cookieSettings({ secure: false, hostPrefix: false }), hasher, totpForPasskey, now,
    notify: (e) => { notified.push(e); }, audit: { write: (e) => { audited.push(e); } }, extend: extendIdentity,
    policy: { ...policy, staffOf: (userId) => identity.account.staffScope(userId), supportOf: (id, at) => identity.account.supportOf(id, at) },
  });
  const contexts = createRequestContexts({ now, auth: { sessions: identity.sessions, cookies: identity.cookies, totpForPasskey, policy: identity.policy, sources } });
  const more = extraRoutes ? extraRoutes({ t, identity, orgKeys }) : [];
  const route = createRouter(guardRoutes([...identityRoutes(identity), ...PROBES, ...more], { contexts }));
  const server = http.createServer(async (req, res) => {
    const rejection = checkRequest(req, []);
    if (rejection) return fail(res, rejection.status, rejection.message, { code: rejection.code });
    try {
      if (!(await route(req, res, new URL(req.url, 'http://localhost')))) fail(res, 404, 'Not found.', { code: 'NOT_FOUND' });
    } catch (err) {
      if (err instanceof BodyError) return fail(res, 400, err.message, { code: 'BAD_REQUEST' });
      if (!res.headersSent) fail(res, 500, 'internal', { code: 'INTERNAL' });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  /** A tiny cookie-keeping client. */
  function client() {
    const jar = new Map();
    const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const keep = (res) => {
      for (const line of res.headers.getSetCookie()) {
        const [pair, ...attrs] = line.split('; ');
        const [name, value] = pair.split('=');
        if (attrs.includes('Max-Age=0') || value === '') jar.delete(name); else jar.set(name, value);
      }
    };
    const call = async (method, path, body, headers = {}) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), Origin: base, Cookie: cookieHeader(), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      keep(res);
      const text = await res.text();
      return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
    };
    return { call, jar };
  }

  let homeOrg = null;
  /** Each user's TOTP secret and unused recovery codes, when addUser set TOTP up. */
  const factors = new Map();

  /** Sets TOTP up for a user through the service (at the app clock); keeps the secret and the recovery codes. */
  async function enrolTotp(email, userId) {
    const { secret } = await identity.mfa.startTotp(userId);
    const recoveryCodes = await identity.mfa.confirmTotp(userId, totpCodeAt(secret, now()));
    factors.set(email, { userId, secret, recoveryCodes: [...recoveryCodes] });
  }

  /**
   * A user with a password; with member, the Owner of the org 'home'; with staff, a platform role. Staff
   * must use a second factor, so they get TOTP unless totp: false. Returns the id.
   */
  async function addUser(email, { password = PASSWORD, status = 'active', member = false, staff = null, totp = Boolean(staff) } = {}) {
    const id = await seedUser(t.admin, email);
    await t.admin.query('update app.users set status = $2 where id = $1', [id, status]);
    await t.admin.query('insert into app.password_credentials (user_id, phc) values ($1, $2)', [id, await hasher.hash(password)]);
    if (member) {
      homeOrg ??= await seedOrg(t.admin, { slug: 'home', plan: 'business' });
      await seedMembership(t.admin, homeOrg, id, await ownerRole(t.admin));
    }
    if (staff) {
      await t.admin.query(`insert into app.platform_staff (user_id, platform_role_id, org_scope, granted_by)
        select $1, r.id, 'all', $1 from app.roles r where r.key = $2 and r.org_id is null`, [id, staff]);
    }
    if (totp) await enrolTotp(email, id);
    return id;
  }

  /**
   * A signed-in client. A user with TOTP finishes with one of their recovery codes (amr pwd + recovery), so
   * any number of sign-ins work at a frozen clock; passkey-only actions still need a TOTP step-up.
   */
  async function signIn(email, password = PASSWORD) {
    const c = client();
    const first = await c.call('POST', '/api/auth/sign-in', { email, password });
    if (first.body?.data?.next !== 'mfa') {
      if (first.status !== 200) throw new Error(`sign-in of ${email} failed: ${JSON.stringify(first.body)}`);
      return c;
    }
    const f = factors.get(email);
    if (!f) throw new Error(`${email} has a second factor the test helper does not know`);
    if (f.recoveryCodes.length === 0) f.recoveryCodes.push(...await identity.mfa.regenerateRecoveryCodes(f.userId));
    const done = await c.call('POST', '/api/auth/mfa', { recoveryCode: f.recoveryCodes.shift() });
    if (done.status !== 200) throw new Error(`the second step of ${email} failed: ${JSON.stringify(done.body)}`);
    return c;
  }

  return {
    t, identity, base, client, addUser, signIn, totpOf: (email) => factors.get(email) ?? null, notified, audited, platformOrg,
    close: async () => { server.close(); await t.close(); },
  };
}
