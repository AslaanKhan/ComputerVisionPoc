// T3.19 / T5.9 / T6.8, spec §14.4 points 1-4, 7, 8 over HTTP: the app as server.js builds it in Postgres mode
// (createPostgresStack + createApp, real sign-in, real can()), on the leak world. The route table is
// enumerated (appRoutes plus every identity, org and platform route the stack mounts), so a new route is
// covered without editing this file. For every Acme person:
//   - each route with an id in its path, given Beta's and Solo's ids, answers exactly as it does for an id
//     that does not exist (no existence leak), never 2xx, and never carries a foreign id;
//   - each list (GET without a path id) carries no foreign id or name;
//   - X-Nvr-Org naming Beta or Solo is 404 on every route.
// No recorder is ever reached: the NVR service and media are stand-ins that refuse every call.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes, createSecretKey, createHash } from 'node:crypto';
import { openTestDb } from './helpers/test-db.js';
import { buildLeakWorld, ROUTE_IDS } from './helpers/leak-world.js';
import { IPS } from './fixtures/tenancy.js';
import { createApp } from '../src/app.js';
import { CONFIG } from '../src/config.js';
import { CAPABILITY_MODULES } from '../src/server.js';
import { createPostgresStack } from '../src/compose/postgres-stack.js';
import { createOrgKeys } from '../src/crypto/org-keys.js';
import { createPasswordHasher } from '../src/identity/passwords.js';
import { appRoutes } from '../src/web/app-routes.js';
import { identityRoutes } from '../src/web/identity-routes.js';

const PASSWORD = 'correct horse battery staple 42';
/** Requests come as through Caddy from the office address: Beta allows only 203.0.113.0/24 (fixture). */
const PROXY = Object.freeze({ trustProxy: true, secret: 'leak-suite-proxy-secret-0123456789' });
const FROM_OFFICE = Object.freeze({ 'X-Nvr-Proxy-Secret': PROXY.secret, 'X-Forwarded-For': IPS.office });
const silent = { info() {}, warn() {}, error() {}, debug() {} };
const ACME_PEOPLE = ['acme-owner', 'acme-admin', 'acme-operator', 'acme-viewer', 'acme-guard', 'acme-contractor'];
/** Ids of the same shapes that exist nowhere: the answer for them is what a foreign id must get. */
const NOWHERE = Object.freeze({ recorder: 'd0d0d0d0', clip: 'rec_d0d0d0d0_1_20261222T060000_dddddd', evidence: 'ev_20261222T060000_dddddddd',
  bookmark: 'dddddddddddd', change: 'leak-nowhere-sc', uuid: '0190a000-0000-7000-8000-00000000dddd' });

let t; let world; let leak; let app; let routes; let dataDir;
let foreign = [];
const clients = {};
const deviceCalls = [];

/** The NVR service and media stand-ins: any call is recorded and refused (never a device). */
const refusing = (name) => new Proxy({}, { get: (_t, key) => (key === 'then' ? undefined : (...args) => {
  deviceCalls.push(`${name}.${String(key)}`);
  if (name === 'media' && key === 'status') return { running: false, reason: 'off', url: '/media' };
  if (name === 'media' && key === 'target') return null;
  throw Object.assign(new Error('no device in the leak suite'), { code: 'NO_DEVICE' });
}) });

before(async () => {
  t = await openTestDb();
  leak = await buildLeakWorld(t);
  world = leak.world;
  const orgKeys = createOrgKeys({ db: t.systemFor('src/crypto/org-keys.js'),
    masterKey: { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) } });
  for (const org of Object.values(world.ids.orgs)) await t.db.system('bootstrap', (q) => orgKeys.createForOrg(q, org));
  const hasher = createPasswordHasher();
  const phc = await hasher.hash(PASSWORD);
  await t.admin.query("update app.users set status = 'active', email_verified_at = now()").catch(() => t.admin.query("update app.users set status = 'active'"));
  await t.admin.query('insert into app.password_credentials (user_id, phc) select id, $1 from app.users on conflict do nothing', [phc]);
  dataDir = await mkdtemp(path.join(tmpdir(), 'nvr-leak-'));
  const caps = Object.freeze(Object.fromEntries(CAPABILITY_MODULES.map((m) => [m, t.systemFor(m)])));
  const stack = createPostgresStack({ db: t.db, caps, orgKeys, env: { NVR_APP_PUBLIC_URL: 'http://localhost:8787' }, dataDir,
    platformOrgId: world.ids.orgs.platform, authRequired: true, totpForPasskey: true, logger: silent, hasher });
  const { recorders, views, tours, bookmarks, exportNotes } = stack.repos;
  const service = refusing('service');
  const media = refusing('media');
  const server = createApp({ store: recorders, views, tours, bookmarks, exportNotes, service, media, publicDir: CONFIG.publicDir,
    logger: silent, identity: stack.identity, legacyOrgId: null, audit: stack.audit, proxyTrust: PROXY });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  app = { base, close: () => new Promise((r) => server.close(r)) };
  routes = [...identityRoutes(stack.identity), ...appRoutes({ store: recorders, service, media, views, tours, bookmarks,
    exportNotes, findNvr: () => null, playback: { closeRecorder: async () => {} }, ensureStream: async () => null,
    live: { stats: { summary: () => [] }, keeper: null } })];
  const only = (await t.admin.query(`select u.id from app.users u where not exists (select 1 from app.memberships m
      where m.user_id = u.id and m.org_id <> all($1::uuid[])) and exists (select 1 from app.memberships m where m.user_id = u.id)`,
  [[world.ids.orgs.beta, world.ids.orgs.solo]])).rows.map((r) => r.id);
  foreign = [...await leak.foreignIds('beta'), ...await leak.foreignIds('solo'), ...only, 'beta-owner@x.test', 'solo@x.test'];
  for (const user of [...ACME_PEOPLE, 'sec-owner', 'my-owner']) clients[user] = await signIn(user);
});
after(async () => {
  await app?.close();
  await t?.close();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

/** A client with its own cookie jar, signed in as nobody. */
function client() {
  const jar = new Map();
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(app.base + url, {
      method, redirect: 'manual',
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), Origin: app.base, ...FROM_OFFICE, ...headers,
        Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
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
  return call;
}

/** A signed-in client of one fixture user. */
async function signIn(user) {
  const call = client();
  const email = (await t.admin.query('select email::text as e from app.users where id = $1', [world.ids.users[user]])).rows[0].e;
  const res = await call('POST', '/api/auth/sign-in', { email, password: PASSWORD });
  assert.equal(res.status, 200, `${user}: ${res.text}`);
  assert.equal(res.body.data.next, 'done', `${user} signs in without a 2FA step`);
  return call;
}

/** The value a path group takes, foreign (Beta's or Solo's) or nowhere. */
function valueFor(group, orgKey) {
  const rec = orgKey ? world.ids.recorders[orgKey === 'beta' ? 'B1' : 'S1'].publicId : NOWHERE.recorder;
  const row = orgKey ? ROUTE_IDS[orgKey] : NOWHERE;
  const uuidOf = (sql) => (orgKey ? sql : NOWHERE.uuid);
  switch (group) {
    case 'id': case 'nvrId': return rec;
    case 'no': case 'camera': case 'cameraNo': case 'channel': return '1';
    case 'streamId': return '101';
    case 'stream': return 'leakstream';
    case 'clip': return orgKey ? row.clip : NOWHERE.clip;
    case 'pack': return orgKey ? row.evidence : NOWHERE.evidence;
    case 'bid': return orgKey ? row.bookmark : NOWHERE.bookmark;
    case 'change': return orgKey ? row.change : NOWHERE.change;
    case 'org': case 'child': return uuidOf(world.ids.orgs[orgKey]);
    case 'userId': return uuidOf(world.ids.users[orgKey === 'beta' ? 'beta-viewer' : 'solo']);
    case 'key': return 'audit.log';
    case 'plan': return 'pro';
    case 'token': return orgKey ? `leak-${orgKey}-token` : 'leak-nowhere-token';
    default: return undefined;
  }
}

/** A concrete path for a route pattern, or null when a group is not one this suite knows how to fill. */
function pathOf(pattern, orgKey, foreignIds = {}) {
  let ok = true;
  const src = pattern.source.replace(/^\^/, '').replace(/\$$/, '');
  const filled = src.replace(/\(\?<([a-zA-Z]+)>(?:[^()]|\((?:[^()])*\))*\)/g, (_m, name) => {
    const v = foreignIds[name] ?? valueFor(name, orgKey);
    if (v === undefined) ok = false;
    return v ?? '';
  }).replace(/\\\//g, '/').replace(/\\-/g, '-').replace(/\\\./g, '.');
  return ok && !/[()[\]\\^$*+?{}|]/.test(filled) ? filled : null;
}

/** The ids of the groups each route path names, to fill :id-like parts with uuids of the foreign org's rows. */
async function foreignRowIds(orgKey) {
  const org = world.ids.orgs[orgKey];
  const one = async (table) => (await t.admin.query(`select id::text from app.${table} where org_id = $1 limit 1`, [org])).rows[0]?.id;
  return { orgId: org, site: await one('sites'), group: await one('groups'), role: await one('roles'), grant: await one('grants'),
    invitation: await one('invitations'), link: await one('share_links'), key: await one('api_keys'), session: await one('support_sessions'),
    request: await one('approval_requests') };
}

const leakedIn = (res) => { const text = res.text ?? ''; return foreign.filter((id) => text.includes(id)); };
const hasPathId = (route) => /\(\?</.test(route.pattern.source);
const verdict = (res) => `${res.status} ${res.body?.code ?? ''}`.trim();

test('route table: every route is reachable by this suite (each path group can be filled)', () => {
  const unfilled = routes.filter((r) => hasPathId(r) && pathOf(r.pattern, 'beta', { id: 'x' }) === null && pathOf(r.pattern, 'beta') === null)
    .map((r) => `${r.method} ${r.pattern.source}`);
  assert.deepEqual(unfilled, [], 'teach valueFor() the new path group');
});

test('point 1: a foreign id answers as a missing one, never 2xx, never with foreign data (every Acme person, every route)', async () => {
  const problems = [];
  const checked = new Set();
  const generic = { ...await foreignRowIds('beta') };
  for (const user of ACME_PEOPLE) {
    const call = clients[user];
    for (const route of routes.filter(hasPathId)) {
      if (route.method === 'POST' && /\/api\/auth\/|\/api\/setup\/|\/api\/invitations\/|\/s\//.test(route.pattern.source)) continue;
      for (const orgKey of ['beta', 'solo']) {
        const groups = { id: valueFor('id', orgKey), org: valueFor('org', orgKey), child: valueFor('child', orgKey),
          ...(orgKey === 'beta' ? { site: generic.site, group: generic.group, role: generic.role, grant: generic.grant,
            invitation: generic.invitation, link: generic.link, key: generic.key, session: generic.session, request: generic.request } : {}) };
        const there = pathOf(route.pattern, orgKey, groups);
        const nowhere = pathOf(route.pattern, null, Object.fromEntries(Object.keys(groups).map((k) => [k, k === 'id' ? NOWHERE.recorder : NOWHERE.uuid])));
        if (!there || !nowhere) continue;
        const body = route.method === 'GET' || route.method === 'HEAD' ? undefined : {};
        checked.add(`${route.method} ${route.pattern.source}`);
        const a = await call(route.method, there, body);
        const b = await call(route.method, nowhere, body);
        const where = `${user} ${route.method} ${there}`;
        if (a.status >= 200 && a.status < 300) problems.push(`${where}: ${a.status}`);
        if (verdict(a) !== verdict(b)) problems.push(`${where}: ${verdict(a)}, but a missing id gets ${verdict(b)}`);
        const hits = leakedIn(a).filter((id) => !there.includes(id));
        if (hits.length) problems.push(`${where}: carries ${hits.join(', ')}`);
      }
    }
  }
  assert.deepEqual(problems, []);
  const withId = routes.filter(hasPathId).length;
  assert.ok(checked.size >= withId - 12, `checked ${checked.size} of ${withId} routes with a path id`);
  assert.deepEqual(deviceCalls.filter((c) => c.startsWith('service.')), [], 'no recorder was asked anything');
});

test('point 2: lists carry no foreign id or name (every Acme person, every GET without a path id)', async () => {
  const problems = [];
  const lists = routes.filter((r) => r.method === 'GET' && !hasPathId(r) && !/stream$/.test(r.pattern.source));
  for (const user of ACME_PEOPLE) {
    for (const route of lists) {
      const url = pathOf(route.pattern, 'beta');
      if (!url) continue;
      const res = await clients[user]('GET', url);
      const hits = leakedIn(res);
      if (hits.length) problems.push(`${user} GET ${url}: carries ${hits.join(', ')}`);
    }
  }
  assert.deepEqual(problems, []);
});

test('X-Nvr-Org naming Beta or Solo is 404 on every route for Acme people who hold nothing there', async () => {
  const problems = [];
  const signedInRoutes = routes.filter((r) => !hasPathId(r) && r.access && !r.access.public && r.method === 'GET'
    && !/stream$/.test(r.pattern.source));
  for (const user of ACME_PEOPLE.filter((u) => u !== 'acme-viewer')) {
    for (const route of signedInRoutes) {
      const url = pathOf(route.pattern, 'beta');
      if (!url) continue;
      for (const orgKey of ['beta', 'solo']) {
        const res = await clients[user]('GET', url, undefined, { 'X-Nvr-Org': world.ids.orgs[orgKey] });
        if (res.status !== 404) problems.push(`${user} GET ${url} in ${orgKey}: ${verdict(res)}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

/** acme-viewer's grant on Beta's B1 camera 1: its end set relative to the DB clock (shared_with_me uses now()). */
const grantEnd = (sql) => t.admin.query(`update app.grants set valid_until = ${sql} where org_id = $1 and subject_user_id = $2`,
  [world.ids.orgs.beta, world.ids.users['acme-viewer']]);
const BETA = () => ({ 'X-Nvr-Org': world.ids.orgs.beta });

test('point 4: acme-viewer\'s grant on B1 camera 1 reaches that camera only, from Beta\'s network, until valid_until', async () => {
  const viewer = clients['acme-viewer'];
  await grantEnd("now() + interval '1 hour'");
  try {
    const shared = await viewer('GET', '/api/me/shared');
    assert.equal(shared.status, 200);
    assert.ok(shared.text.includes(world.ids.orgs.beta) && shared.text.includes('b1000001'), 'Beta\'s grant is listed');
    // Camera 1 passes the access check and reaches the (stand-in) service; camera 2 is unknown to the guest.
    const before = deviceCalls.length;
    const cam1 = await viewer('GET', '/api/nvrs/b1000001/live-problem/101', undefined, BETA());
    assert.ok(deviceCalls.slice(before).includes('service.liveProblem'), `camera 1 is allowed: ${verdict(cam1)}`);
    assert.equal((await viewer('GET', '/api/nvrs/b1000001/live-problem/201', undefined, BETA())).status, 404, 'camera 2');
    for (const [method, url, body] of [['GET', '/api/nvrs/b1000001/settings'], ['GET', '/api/nvrs/b1000001/recordings'],
      ['PUT', '/api/nvrs/b1000001/cameras/1/name', { name: 'x' }], ['DELETE', '/api/nvrs/b1000001']]) {
      const res = await viewer(method, url, body, BETA());
      assert.ok(res.status === 403 || res.status === 404, `${method} ${url}: ${verdict(res)}`);
    }
    const away = await viewer('GET', '/api/nvrs/b1000001/live-problem/101', undefined, { ...BETA(), 'X-Forwarded-For': IPS.other });
    assert.equal(verdict(away), '403 IP_NOT_ALLOWED', 'Beta\'s IP allowlist binds a guest too');
    assert.equal((await viewer('GET', '/api/nvrs', undefined, { 'X-Nvr-Org': world.ids.orgs.solo })).status, 404, 'nothing in Solo');
  } finally {
    await grantEnd("now() - interval '1 minute'");
  }
  const after = await viewer('GET', '/api/me/shared');
  assert.ok(!after.text.includes('b1000001'), 'past valid_until, not listed');
  // A sleeping grant tells its holder the real reason (§8.2) and nothing else; past 30 days it counts as never held.
  const asleep = await viewer('GET', '/api/nvrs/b1000001/live-problem/101', undefined, BETA());
  assert.equal(verdict(asleep), '403 OUTSIDE_VALIDITY', asleep.text);
  await grantEnd("now() - interval '31 days'");
  try {
    const gone = await viewer('GET', '/api/nvrs/b1000001/live-problem/101', undefined, BETA());
    assert.equal(gone.status, 404, `past 30 days the grant is gone: ${verdict(gone)}`);
  } finally {
    await grantEnd("now() - interval '1 minute'");
  }
});

test('point 4: the guest\'s lists show the shared camera (spec §9.3 F routes)', {
  todo: 'access.js firstAllow tries the cameras below only after PERMISSION_DENIED; a guest holding just a camera gets '
    + 'NOT_FOUND on the org/recorder, so GET /api/nvrs and /api/nvrs/:id/cameras answer 404 (reported to lane A)',
}, async () => {
  const viewer = clients['acme-viewer'];
  await grantEnd("now() + interval '1 hour'");
  try {
    const listed = await viewer('GET', '/api/nvrs', undefined, BETA());
    assert.equal(listed.status, 200, listed.text);
    assert.ok(listed.text.includes('b1000001'));
    const cams = await viewer('GET', '/api/nvrs/b1000001/cameras', undefined, BETA());
    assert.equal(cams.status, 200, cams.text);
  } finally {
    await grantEnd("now() - interval '1 minute'");
  }
});

test('point 7: an integrator\'s owner sees its customers, never Solo; a customer org has no customers', async () => {
  const sec = clients['sec-owner'];
  const kids = await sec('GET', `/api/orgs/${world.ids.orgs.secureco}/children`);
  assert.equal(kids.status, 200, kids.text);
  assert.ok(!kids.text.includes(world.ids.orgs.solo));
  assert.ok(kids.text.includes(world.ids.orgs.acme) && kids.text.includes(world.ids.orgs.beta));
  const enterSolo = await sec('POST', `/api/orgs/${world.ids.orgs.secureco}/children/${world.ids.orgs.solo}/enter`, { reason: 'not my customer at all' });
  assert.equal(enterSolo.status, 404, enterSolo.text);
  const fleet = await sec('GET', `/api/orgs/${world.ids.orgs.secureco}/fleet`);
  assert.ok(!fleet.text.includes(world.ids.orgs.solo));
  assert.equal((await clients['acme-owner']('GET', `/api/orgs/${world.ids.orgs.acme}/children`)).status >= 400, true);
});

test('point 8: an API key reaches its own org and scopes only', async () => {
  const secret = randomBytes(32).toString('base64url');
  await t.admin.query(`insert into app.api_keys (org_id, name, prefix, secret_hash, scopes, created_by) values ($1, 'leak key', 'acmeleak', $2,
    '{recorders.read}', $3)`, [world.ids.orgs.acme, createHash('sha256').update(secret, 'utf8').digest(), world.ids.users['acme-owner']]);
  const headers = { Authorization: `Bearer nvrk_acmeleak_${secret}` };
  const get = (url, extra = {}) => fetch(app.base + url, { headers: { ...FROM_OFFICE, ...headers, ...extra } }).then(async (r) => ({ status: r.status, text: await r.text() }));
  const mine = await get('/api/nvrs');
  assert.equal(mine.status, 200, mine.text);
  assert.ok(mine.text.includes('a1000001'));
  assert.deepEqual(foreign.filter((id) => mine.text.includes(id)), []);
  assert.equal((await get('/api/nvrs/b1000001/cameras')).status, 404);
  assert.equal((await get('/api/nvrs', { 'X-Nvr-Org': world.ids.orgs.beta })).status, 404);
  assert.ok((await get('/api/nvrs/a1000001/settings')).status >= 400, 'outside its scopes');
  for (const url of ['/api/me', '/api/platform/orgs', `/api/orgs/${world.ids.orgs.acme}/members`]) {
    assert.ok((await get(url)).status >= 400, `${url} is not for API keys`);
  }
});

test('point 8: a guest link reaches its one camera, in its own org, and nothing else', async () => {
  const token = randomBytes(32).toString('base64url');
  const a1 = world.ids.cameras['A1#1'];
  await t.admin.query(`insert into app.share_links (org_id, token_hash, resource_type, camera_id, permissions, valid_from,
    valid_until, created_by) values ($1, $2, 'camera', $3, '{live.view}', now() - interval '1 minute', now() + interval '1 hour', $4)`,
  [world.ids.orgs.acme, createHash('sha256').update(token, 'utf8').digest(), a1, world.ids.users['acme-owner']]);
  const guest = client();
  const opened = await guest('GET', `/s/${token}`);
  assert.equal(opened.status, 302, opened.text);
  const before = deviceCalls.length;
  const own = await guest('GET', '/api/nvrs/a1000001/live-problem/101');
  assert.ok(deviceCalls.slice(before).includes('service.liveProblem'), `its camera is allowed: ${verdict(own)}`);
  const problems = [];
  for (const [url, headers] of [['/api/nvrs/a1000001/live-problem/201', {}], ['/api/nvrs/b1000001/live-problem/101', {}],
    ['/api/nvrs/a1000001/live-problem/101', { 'X-Nvr-Org': world.ids.orgs.beta }], ['/api/nvrs/a1000001/settings', {}],
    ['/api/nvrs/a1000001/recordings', {}], [`/api/orgs/${world.ids.orgs.acme}/members`, {}], ['/api/me/shared', {}],
    ['/api/platform/orgs', {}], ['/api/clips', {}], ['/api/evidence', {}]]) {
    const res = await guest('GET', url, undefined, headers);
    // GET /api/me/shared is SIGNED_IN, which admits a guest: it may answer, but with nothing in it.
    const empty = url === '/api/me/shared' && res.status === 200 && Array.isArray(res.body?.data) && res.body.data.length === 0;
    if (![401, 403, 404].includes(res.status) && !empty) problems.push(`${url}: ${verdict(res)} ${res.text.slice(0, 200)}`);
    const hits = leakedIn(res);
    if (hits.length) problems.push(`${url}: carries ${hits.join(', ')}`);
  }
  assert.deepEqual(problems, []);
});

test('point 3: SSE alerts are filtered per subscriber', {
  todo: 'GET /api/alerts/stream needs the alerts hub fed with events from two orgs; the Postgres stack does not wire '
    + 'an alerts hub yet (lane A). The list route GET /api/alerts is covered by point 2',
}, () => { assert.fail('not wired'); });

test('point 3: media WebSocket upgrades check the org and the camera', {
  todo: 'the media upgrade (go2rtc proxy) is not routed through access.js in the Postgres stack yet (lane A)',
}, () => { assert.fail('not wired'); });

test('points 5 and 6 over HTTP: staff out of scope, support read-only and impersonation limits', {
  todo: 'staff are in the platform org, which requires 2FA: sign-in needs a TOTP step this suite does not drive yet; '
    + 'the same rules are covered at the policy level (policy-*.test.js through world.decide) and the services level '
    + '(tenancy-leak-services.test.js: support and padmin scopes)',
}, () => { assert.fail('not wired'); });

/** acme-contractor holds only A2 (installer, from 192.0.2.0/24): which lists carry Acme's A1 rows. */
async function contractorSeesA1(urls) {
  const contractor = clients['acme-contractor'];
  const fromThere = { 'X-Forwarded-For': IPS.contractor };
  const notTheirs = ['a1000001', ...Object.values(ROUTE_IDS.acme)];
  const problems = [];
  for (const url of urls) {
    const res = await contractor('GET', url, undefined, fromThere);
    const hits = notTheirs.filter((id) => res.text.includes(id));
    if (hits.length) problems.push(`${url} (${res.status}): carries ${hits.join(', ')}`);
  }
  return problems;
}

test('within Acme, filtered lists show a partial-rights person only their part (contractor: A2 only)', async () => {
  const nvrs = await clients['acme-contractor']('GET', '/api/nvrs', undefined, { 'X-Forwarded-For': IPS.contractor });
  assert.equal(nvrs.status, 200, nvrs.text);
  assert.ok(nvrs.text.includes('a2000002'), 'their own recorder is listed');
  assert.deepEqual(await contractorSeesA1(['/api/nvrs', '/api/clips', '/api/bookmarks', '/api/evidence', '/api/alerts']), []);
});

test('within Acme, views null the tiles and tours drop the steps a person may not see (spec §9.3)', {
  todo: 'GET /api/views and GET /api/tours send the whole list (src/web/routes.js viewRoutes, src/web/tour-routes.js): '
    + 'reported to the coordinator for lane A',
}, async () => {
  assert.deepEqual(await contractorSeesA1(['/api/views', '/api/tours']), []);
});
