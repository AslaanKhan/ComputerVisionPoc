// The leak suites' app (T3.19): the server as server.js builds it in Postgres mode (createPostgresStack +
// createApp, real sign-in, real can()), on the leak world, listening on a loopback port. Requests come as
// through Caddy from the office address (Beta allows only 203.0.113.0/24 in the fixture). No recorder is
// ever reached: the NVR service and media are stand-ins that record and refuse every call.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes, createSecretKey } from 'node:crypto';
import { openTestDb } from './test-db.js';
import { buildLeakWorld } from './leak-world.js';
import { IPS } from '../fixtures/tenancy.js';
import { createApp } from '../../src/app.js';
import { CONFIG } from '../../src/config.js';
import { CAPABILITY_MODULES } from '../../src/server.js';
import { createPostgresStack } from '../../src/compose/postgres-stack.js';
import { createOrgKeys } from '../../src/crypto/org-keys.js';
import { createPasswordHasher } from '../../src/identity/passwords.js';
import { totpCodeAt } from '../../src/identity/totp.js';

export const PASSWORD = 'correct horse battery staple 42';
export const PROXY = Object.freeze({ trustProxy: true, secret: 'leak-suite-proxy-secret-0123456789' });
export const FROM_OFFICE = Object.freeze({ 'X-Nvr-Proxy-Secret': PROXY.secret, 'X-Forwarded-For': IPS.office });
const silent = { info() {}, warn() {}, error() {}, debug() {} };
const STEP_MS = 30e3;

/** The NVR service and media stand-ins: any call is recorded and refused (never a device). */
function refusing(name, calls) {
  return new Proxy({}, { get: (_t, key) => (key === 'then' ? undefined : () => {
    calls.push(`${name}.${String(key)}`);
    if (name === 'media' && key === 'status') return { running: false, reason: 'off', url: '/media' };
    if (name === 'media' && key === 'target') return null;
    throw Object.assign(new Error('no device in the leak suite'), { code: 'NO_DEVICE' });
  }) });
}

/** A fetch client with its own cookie jar against base. */
function makeClient(base) {
  const jar = new Map();
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(base + url, {
      method, redirect: 'manual',
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), Origin: base, ...FROM_OFFICE, ...headers,
        Cookie: cookie() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const line of res.headers.getSetCookie()) {
      const [name, value] = line.split(';')[0].split('=');
      if (value) jar.set(name, value); else jar.delete(name);
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, body: json, text, location: res.headers.get('location') };
  };
  /** A GET whose body is left unread (an event stream): the caller reads and aborts it. */
  /** The Cookie header this client sends (for a raw WebSocket upgrade). */
  call.cookie = cookie;
  call.open = (url, headers = {}, signal = undefined) => fetch(base + url, { headers: { ...FROM_OFFICE, ...headers, Cookie: cookie() }, signal });
  return call;
}

/**
 * TOTP codes for one secret, each from a time step not used before (the server refuses a replayed step and
 * accepts one step either side): the current step, else the next; when that is used too, waits for the clock.
 */
function codesFor(secret) {
  let last = -Infinity;
  return async () => {
    let now = Math.floor(Date.now() / STEP_MS);
    while (last + 1 > now + 1) {
      await new Promise((r) => setTimeout(r, (now + 1) * STEP_MS - Date.now() + 50));
      now = Math.floor(Date.now() / STEP_MS);
    }
    last = Math.max(now, last + 1);
    return totpCodeAt(secret, last * STEP_MS);
  };
}

async function startServer(t, world, alerts) {
  const orgKeys = createOrgKeys({ db: t.systemFor('src/crypto/org-keys.js'),
    masterKey: { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) } });
  for (const org of Object.values(world.ids.orgs)) await t.db.system('bootstrap', (q) => orgKeys.createForOrg(q, org));
  const hasher = createPasswordHasher();
  const phc = await hasher.hash(PASSWORD);
  await t.admin.query("update app.users set status = 'active', email_verified_at = now()");
  await t.admin.query('insert into app.password_credentials (user_id, phc) select id, $1 from app.users on conflict do nothing', [phc]);
  const dataDir = await mkdtemp(path.join(tmpdir(), 'nvr-leak-'));
  const caps = Object.freeze(Object.fromEntries(CAPABILITY_MODULES.map((m) => [m, t.systemFor(m)])));
  const stack = createPostgresStack({ db: t.db, caps, orgKeys, env: { NVR_APP_PUBLIC_URL: 'http://localhost:8787' }, dataDir,
    platformOrgId: world.ids.orgs.platform, authRequired: true, totpForPasskey: true, logger: silent, hasher });
  const deviceCalls = [];
  const { recorders, views, tours, bookmarks, exportNotes } = stack.repos;
  const service = refusing('service', deviceCalls);
  const media = refusing('media', deviceCalls);
  const server = createApp({ store: recorders, views, tours, bookmarks, exportNotes, service, media, publicDir: CONFIG.publicDir,
    logger: silent, identity: stack.identity, legacyOrgId: null, audit: stack.audit, proxyTrust: PROXY, alerts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { stack, service, media, deviceCalls, server, dataDir };
}

/**
 * @param {{ alerts?: object|null }} [options]  alerts: a stand-in for src/alerts (its hub), for the SSE stream
 * @returns {Promise<{ t: any, leak: any, world: any, stack: any, service: any, media: any, deviceCalls: string[],
 *   base: string, client: () => Function, signIn: (user: string) => Promise<Function>,
 *   staffSignIn: (user: string) => Promise<{ call: Function, code: () => Promise<string> }>, close: () => Promise<void> }>}
 */
export async function openLeakApp({ alerts = null } = {}) {
  const t = await openTestDb();
  const leak = await buildLeakWorld(t);
  const { world } = leak;
  const { stack, service, media, deviceCalls, server, dataDir } = await startServer(t, world, alerts);
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = () => makeClient(base);
  const emailOf = async (user) => (await t.admin.query('select email::text as e from app.users where id = $1', [world.ids.users[user]])).rows[0].e;

  /** A signed-in client of a fixture user who has no second factor. */
  const signIn = async (user) => {
    const call = client();
    const res = await call('POST', '/api/auth/sign-in', { email: await emailOf(user), password: PASSWORD });
    assert.equal(res.status, 200, `${user}: ${res.text}`);
    assert.equal(res.body.data.next, 'done', `${user} signs in without a 2FA step`);
    return call;
  };

  /**
   * Platform staff: the platform org requires 2FA, so the first sign-in only lets them enrol TOTP. Enrols
   * through the routes; confirming finishes the sign-in. code() gives a code of an unused step (step-up).
   */
  const staffSignIn = async (user) => {
    const email = await emailOf(user);
    const setup = client();
    const first = await setup('POST', '/api/auth/sign-in', { email, password: PASSWORD });
    assert.equal(first.status, 200, `${user}: ${first.text}`);
    const start = await setup('POST', '/api/me/mfa/totp', {});
    assert.equal(start.status, 200, `${user} enrols TOTP: ${start.text}`);
    const code = codesFor(start.body.data.secret);
    const confirm = await setup('POST', '/api/me/mfa/totp/confirm', { code: await code() });
    assert.equal(confirm.status, 200, `${user} confirms TOTP: ${confirm.text}`);
    // With the limited session, confirming finishes the sign-in: the same client now has a full session.
    const me = await setup('GET', '/api/me');
    assert.equal(me.status, 200, `${user} is signed in after confirming: ${me.text}`);
    return { call: setup, code };
  };

  const close = async () => {
    await new Promise((r) => server.close(r));
    await t.close();
    await rm(dataDir, { recursive: true, force: true });
  };
  return { t, leak, world, stack, service, media, deviceCalls, base, client, signIn, staffSignIn, close };
}
