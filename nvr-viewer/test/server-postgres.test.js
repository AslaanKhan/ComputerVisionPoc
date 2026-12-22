// T1.11 the storage switch and the composition root (spec §2.4, §15.3), on PGlite: createApp on the
// Postgres stack (src/compose/postgres-stack.js) serves /api/nvrs with sign-in off (the legacy principal in
// MoreYeahs) and with sign-in required (sign-in -> /api/me -> recorders, each user seeing their own org's).
// The startup checks refuse a schema mismatch, a login role that gets around RLS, and a wrong master key.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createSecretKey } from 'node:crypto';
import { openTestDb } from './helpers/test-db.js';
import { seedUser, seedMembership, ownerRole, seedRecorder } from './helpers/db-seed.js';
import { createApp } from '../src/app.js';
import { createNvrService } from '../src/nvr-service.js';
import { CONFIG } from '../src/config.js';
import { CAPABILITY_MODULES } from '../src/server.js';
import { createPostgresStack } from '../src/compose/postgres-stack.js';
import { createOrgKeys } from '../src/crypto/org-keys.js';
import { createPasswordHasher } from '../src/identity/passwords.js';
import { syncCatalogue } from '../src/policy/sync.js';
import {
  readStorageConfig, runStartupChecks, checkLoginRole, checkMasterKey, StartupCheckError, SECRET_DEFAULTS,
} from '../src/db/startup-checks.js';

const silent = { info() {}, warn() {}, error() {} };
const media = { status: () => ({ running: false, reason: 'off', url: '/media' }), target: () => null, registerStream: async () => true };
const RECORDER = Object.freeze({ name: 'Shop', host: '10.20.30.40', vendor: 'hikvision', username: 'admin', password: 'pw' });
const PASSWORD = 'correct horse battery staple 42';
const masterKey = () => ({ kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) });

/** A migrated database with the catalogue, a platform org and MoreYeahs, each with a data key and a site. */
async function openWorld() {
  const t = await openTestDb();
  await t.systemFor('src/server.js').system('policy-load', (q) => syncCatalogue(q));
  const orgKeys = createOrgKeys({ db: t.systemFor('src/crypto/org-keys.js'), masterKey: masterKey() });
  const makeOrg = (slug, kind = 'business', plan = 'business') => t.db.system('bootstrap', async (q) => {
    const org = (await q.query('insert into app.orgs (slug, name, kind, plan_key) values ($1, $2, $3, $4) returning id', [slug, slug, kind, plan])).rows[0].id;
    await orgKeys.createForOrg(q, org);
    await q.query("insert into app.sites (org_id, name) values ($1, 'Main site')", [org]);
    return org;
  });
  const platform = await makeOrg('platform', 'platform', 'internal');
  const moreyeahs = await makeOrg('moreyeahs');
  const caps = Object.freeze(Object.fromEntries(CAPABILITY_MODULES.map((m) => [m, t.systemFor(m)])));
  return { t, orgKeys, caps, platform, moreyeahs, makeOrg };
}

/** createApp on the stack, as server.js builds it. */
async function serve(world, { authRequired }) {
  const stack = createPostgresStack({
    db: world.t.db, caps: world.caps, orgKeys: world.orgKeys, env: { NVR_APP_PUBLIC_URL: 'http://localhost:8787' },
    dataDir: CONFIG.dataDir, platformOrgId: world.platform, authRequired, totpForPasskey: true, logger: silent,
    hasher: createPasswordHasher(),
  });
  const { recorders, views, tours, bookmarks, exportNotes } = stack.repos;
  const server = createApp({
    store: recorders, views, tours, bookmarks, exportNotes, service: createNvrService({ timeoutMs: 2000 }), media,
    publicDir: CONFIG.publicDir, logger: silent, identity: stack.identity, legacyOrgId: authRequired ? null : world.moreyeahs, audit: stack.audit,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const jar = new Map();
  const call = async (method, url, body, { headers = {}, cookies = true } = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), Origin: base, ...headers,
        ...(cookies ? { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const line of res.headers.getSetCookie()) {
      const [name, value] = line.split(';')[0].split('=');
      if (value) jar.set(name, value); else jar.delete(name);
    }
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { stack, call, close: () => new Promise((r) => server.close(r)) };
}

describe('sign-in off: the legacy principal works in MoreYeahs', () => {
  let world; let app;
  before(async () => { world = await openWorld(); app = await serve(world, { authRequired: false }); });
  after(async () => { await app.close(); await world.t.close(); });

  test('recorders are added and listed, and land in MoreYeahs', async () => {
    const added = await app.call('POST', '/api/nvrs', RECORDER);
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const listed = await app.call('GET', '/api/nvrs');
    assert.deepEqual(listed.body.data.map((n) => n.name), ['Shop']);
    const { rows } = await world.t.admin.query('select org_id from app.recorders');
    assert.deepEqual(rows.map((r) => r.org_id), [world.moreyeahs]);
  });

  test('outside a request the recorders are read through the system list, and nothing is written', async () => {
    const all = await app.stack.repos.recorders.list();
    assert.deepEqual(all.map((n) => n.name), ['Shop']);
    assert.throws(() => app.stack.repos.recorders.add(RECORDER), /needs a request scope/);
    assert.throws(() => app.stack.repos.views.list(), /needs a request scope/);
  });
});

describe('sign-in required: sign-in, /api/me and each org\'s own recorders', () => {
  let world; let app; let acme;
  before(async () => {
    world = await openWorld();
    acme = await world.makeOrg('acme');
    const hasher = createPasswordHasher();
    const ann = await seedUser(world.t.admin, 'ann@example.com');
    await world.t.admin.query("update app.users set status = 'active' where id = $1", [ann]);
    await world.t.admin.query('insert into app.password_credentials (user_id, phc) values ($1, $2)', [ann, await hasher.hash(PASSWORD)]);
    await seedMembership(world.t.admin, world.moreyeahs, ann, await ownerRole(world.t.admin));
    app = await serve(world, { authRequired: true });
  });
  after(async () => { await app.close(); await world.t.close(); });

  test('nothing but sign-in works before signing in', async () => {
    const res = await app.call('GET', '/api/nvrs');
    assert.equal(res.status, 401);
    assert.equal(res.body.code, 'UNAUTHENTICATED');
  });

  test('a member signs in, sees /api/me, adds a recorder and lists only their org\'s', async () => {
    const acmeSite = (await world.t.admin.query('select id from app.sites where org_id = $1', [acme])).rows[0].id;
    await seedRecorder(world.t.admin, acme, acmeSite, { publicId: 'acacacac' });
    const signedIn = await app.call('POST', '/api/auth/sign-in', { email: 'ann@example.com', password: PASSWORD });
    assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
    const me = await app.call('GET', '/api/me');
    assert.equal(me.status, 200);
    assert.equal(me.body.data.user.email, 'ann@example.com');
    assert.equal(me.body.data.capabilities.org.id, world.moreyeahs);
    const added = await app.call('POST', '/api/nvrs', RECORDER);
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const listed = await app.call('GET', '/api/nvrs');
    assert.deepEqual(listed.body.data.map((n) => n.name), ['Shop'], 'not acme\'s recorder');
    assert.equal((await app.call('GET', '/api/nvrs/acacacac/overview')).status, 404);
    const { rows } = await world.t.admin.query("select org_id from app.recorders where name = 'Shop'");
    assert.deepEqual(rows.map((r) => r.org_id), [world.moreyeahs]);
    // The add is audited with who did it (§9.1); the list, a plain read, is not.
    const audited = (await world.t.admin.query(
      "select action, outcome, actor_kind, org_id from app.audit_events where action like 'recorders.%' order by id",
    )).rows;
    assert.deepEqual(audited.map((r) => [r.action, r.outcome, r.actor_kind, r.org_id]),
      [['recorders.manage', 'success', 'user', world.moreyeahs]]);
  });

  test('the org routes are mounted: members, and an API key that reads recorders with a Bearer header', async () => {
    const members = await app.call('GET', `/api/orgs/${world.moreyeahs}/members`);
    assert.equal(members.status, 200, JSON.stringify(members.body));
    assert.ok(JSON.stringify(members.body).includes('ann@example.com'));
    const made = await app.call('POST', `/api/orgs/${world.moreyeahs}/api-keys`, { name: 'Reports', scopes: ['recorders.read'] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const bearer = { headers: { Authorization: `Bearer ${made.body.data.key}` }, cookies: false };
    const listed = await app.call('GET', '/api/nvrs', undefined, bearer);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.deepEqual(listed.body.data.map((n) => n.name), ['Shop']);
    assert.equal((await app.call('GET', '/api/nvrs', undefined, { cookies: false })).status, 401);
    assert.equal((await app.call('GET', '/api/platform/orgs')).status >= 403, true, 'a member is not platform staff');
  });
});

describe('the storage switch and the startup checks (§2.4, §15.3)', () => {
  test('json by default, postgres with its secret files, anything else refused', () => {
    assert.equal(readStorageConfig({}).storage, 'json');
    const pg = readStorageConfig({ NVR_APP_STORAGE: 'postgres', NVR_APP_DB_URL_FILE: '/x/app' });
    assert.deepEqual([pg.appUrlFile, pg.systemUrlFile, pg.masterKeyFile], ['/x/app', SECRET_DEFAULTS.systemUrl, SECRET_DEFAULTS.masterKey]);
    assert.throws(() => readStorageConfig({ NVR_APP_STORAGE: 'mysql' }), StartupCheckError);
  });

  test('the schema and the master key pass on a migrated database; a wrong key is refused', async () => {
    const world = await openWorld();
    try {
      const warnings = await runStartupChecks({ app: world.t.admin, orgKeys: world.orgKeys, keyedOrgId: world.moreyeahs, checkRole: false });
      assert.deepEqual(warnings, []);
      const stranger = createOrgKeys({ db: world.t.systemFor('src/crypto/org-keys.js'), masterKey: masterKey() });
      await assert.rejects(checkMasterKey(stranger, world.moreyeahs), StartupCheckError);
      const first = await runStartupChecks({ app: world.t.admin, orgKeys: world.orgKeys, keyedOrgId: null, checkRole: false });
      assert.match(first[0], /bootstrap/);
    } finally {
      await world.t.close();
    }
  });

  test('a schema the build does not expect is refused', async () => {
    const fake = { query: async () => ({ rows: [{ version: 1, name: '0001_x.sql', sha256: 'x' }] }) };
    await assert.rejects(runStartupChecks({ app: fake, orgKeys: null, keyedOrgId: null, checkRole: false }), StartupCheckError);
  });

  test('a login role that is a superuser, has BYPASSRLS or owns app tables is refused', async () => {
    const role = (r) => ({ query: async () => ({ rows: [{ name: 'nvr_app', superuser: false, bypass: false, owned: 0, ...r }] }) });
    await checkLoginRole(role({}));
    for (const bad of [{ superuser: true }, { bypass: true }, { owned: 3 }]) {
      await assert.rejects(checkLoginRole(role(bad)), StartupCheckError, JSON.stringify(bad));
    }
  });
});
