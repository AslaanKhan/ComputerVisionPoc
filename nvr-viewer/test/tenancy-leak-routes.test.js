// T3.19 / T5.9 / T6.8, spec §14.4 points 1-4, 7, 8 over HTTP: the app as server.js builds it in Postgres mode
// (createPostgresStack + createApp, real sign-in, real can()), on the leak world. The route table is
// enumerated (appRoutes plus every identity, org and platform route the stack mounts), so a new route is
// covered without editing this file. For every Acme person:
//   - each route with an id in its path, given Beta's and Solo's ids, answers exactly as it does for an id
//     that does not exist (no existence leak), never 2xx, and never carries a foreign id;
//   - each list (GET without a path id) carries no foreign id or name;
//   - X-Nvr-Org naming Beta or Solo is 404 on every route.
// No recorder is ever reached: the NVR service and media are stand-ins that refuse every call. Points 3, 5 and 6
// are in tenancy-leak-alerts, tenancy-leak-media and tenancy-leak-staff.test.js.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { ROUTE_IDS } from './helpers/leak-world.js';
import { openLeakApp, FROM_OFFICE } from './helpers/leak-app.js';
import { IPS } from './fixtures/tenancy.js';
import { appRoutes } from '../src/web/app-routes.js';
import { identityRoutes } from '../src/web/identity-routes.js';

const ACME_PEOPLE = ['acme-owner', 'acme-admin', 'acme-operator', 'acme-viewer', 'acme-guard', 'acme-contractor'];
/** Ids of the same shapes that exist nowhere: the answer for them is what a foreign id must get. */
const NOWHERE = Object.freeze({ recorder: 'd0d0d0d0', clip: 'rec_d0d0d0d0_1_20261222T060000_dddddd', evidence: 'ev_20261222T060000_dddddddd',
  bookmark: 'dddddddddddd', change: 'leak-nowhere-sc', uuid: '0190a000-0000-7000-8000-00000000dddd' });

let L; let t; let world; let leak; let routes; let deviceCalls; let client;
let foreign = [];
const clients = {};

before(async () => {
  L = await openLeakApp();
  ({ t, world, leak, deviceCalls, client } = L);
  const { recorders, views, tours, bookmarks, exportNotes } = L.stack.repos;
  routes = [...identityRoutes(L.stack.identity), ...appRoutes({ store: recorders, service: L.service, media: L.media, views, tours,
    bookmarks, exportNotes, findNvr: () => null, playback: { closeRecorder: async () => {} }, ensureStream: async () => null,
    live: { stats: { summary: () => [] }, keeper: null } })];
  const only = (await t.admin.query(`select u.id from app.users u where not exists (select 1 from app.memberships m
      where m.user_id = u.id and m.org_id <> all($1::uuid[])) and exists (select 1 from app.memberships m where m.user_id = u.id)`,
  [[world.ids.orgs.beta, world.ids.orgs.solo]])).rows.map((r) => r.id);
  foreign = [...await leak.foreignIds('beta'), ...await leak.foreignIds('solo'), ...only, 'beta-owner@x.test', 'solo@x.test'];
  for (const user of [...ACME_PEOPLE, 'sec-owner', 'my-owner']) clients[user] = await L.signIn(user);
});
after(async () => { await L?.close(); });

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
    case 'provider': return 'google';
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
      // A sign-in provider's name is not an org's resource (and start/callback would talk to the provider).
      if (/oidc/.test(route.pattern.source)) continue;
      for (const orgKey of ['beta', 'solo']) {
        const groups = { id: valueFor('id', orgKey), org: valueFor('org', orgKey), child: valueFor('child', orgKey),
          ...(orgKey === 'beta' ? { site: generic.site, group: generic.group, role: generic.role, grant: generic.grant,
            invitation: generic.invitation, link: generic.link, key: generic.key, session: generic.session, request: generic.request } : {}) };
        const there = pathOf(route.pattern, orgKey, groups);
        const nowhere = pathOf(route.pattern, null, Object.fromEntries(Object.keys(groups).map((k) => [k, k === 'id' ? NOWHERE.recorder : NOWHERE.uuid])));
        if (!there || !nowhere) continue;
        const body = route.method === 'GET' || route.method === 'HEAD' ? undefined : {};
        checked.add(`${route.method} ${route.pattern.source}`);
        // Both calls start from the same rate-limit state: every request here comes from the one office
        // address, and the public invitation page allows 30 a minute from it (this test makes about 48).
        if (/\/api\/invitations\//.test(route.pattern.source)) await t.admin.query("delete from app.rate_limits where key like 'invite-open:%'");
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

test('point 4: the guest\'s lists show the shared camera (spec §9.3 F routes)', async () => {
  const viewer = clients['acme-viewer'];
  await grantEnd("now() + interval '1 hour'");
  try {
    const listed = await viewer('GET', '/api/nvrs', undefined, BETA());
    assert.equal(listed.status, 200, listed.text);
    assert.ok(listed.text.includes('b1000001'));
    // Access lets it through; this suite has no device to answer the camera list itself (the service throws).
    const cams = await viewer('GET', '/api/nvrs/b1000001/cameras', undefined, BETA());
    assert.ok(![401, 403, 404].includes(cams.status), cams.text);
  } finally {
    await grantEnd("now() - interval '1 minute'");
  }
});

test('someone given one camera sees its recorder, whether it answers, and its recordings page (either right alone)', async () => {
  const viewer = clients['acme-viewer'];
  const { rows: [was] } = await t.admin.query('select id, role_id from app.grants where org_id = $1 and subject_user_id = $2',
    [world.ids.orgs.beta, world.ids.users['acme-viewer']]);
  await grantEnd("now() + interval '1 hour'");
  try {
    for (const perm of ['live.view', 'playback.view']) {
      const { rows: [role] } = await t.admin.query("insert into app.roles (org_id, scope, name) values ($1, 'org', $2) returning id",
        [world.ids.orgs.beta, `Only ${perm}`]);
      await t.admin.query('insert into app.role_permissions (org_id, role_id, permission) values ($1, $2, $3)', [world.ids.orgs.beta, role.id, perm]);
      await t.admin.query('update app.grants set role_id = $1 where id = $2', [role.id, was.id]);
      const reached = async (url) => {
        const res = await viewer('GET', url, undefined, BETA());
        return ![401, 403, 404].includes(res.status);
      };
      const list = await viewer('GET', '/api/nvrs', undefined, BETA());
      assert.equal(list.status, 200, `${perm}: ${list.text}`);
      assert.ok(list.text.includes('b1000001'), perm);
      // The stand-in service refuses every call after the access check, so "reached" is all there is to see.
      assert.equal(await reached('/api/nvrs/b1000001/health'), true, `${perm}: health`);
      assert.equal(await reached('/api/nvrs/b1000001/cameras'), true, `${perm}: cameras`);
      assert.equal(await reached('/api/nvrs/b1000001/recordings/support'), perm === 'playback.view', `${perm}: recordings`);
      assert.equal(await reached('/api/nvrs/b1000001/overview'), false, `${perm}: disks and details stay with health.view`);
    }
  } finally {
    await t.admin.query('update app.grants set role_id = $1 where id = $2', [was.role_id, was.id]);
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
  const get = (url, extra = {}) => fetch(L.base + url, { headers: { ...FROM_OFFICE, ...headers, ...extra } }).then(async (r) => ({ status: r.status, text: await r.text() }));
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
    ['/api/platform/orgs', {}], ['/api/clips', {}], ['/api/evidence', {}], ['/api/nvrs', {}], ['/api/nvrs/a1000001/health', {}]]) {
    const res = await guest('GET', url, undefined, headers);
    // GET /api/me/shared is SIGNED_IN, which admits a guest: it may answer, but with nothing in it.
    const empty = url === '/api/me/shared' && res.status === 200 && Array.isArray(res.body?.data) && res.body.data.length === 0;
    if (![401, 403, 404].includes(res.status) && !empty) problems.push(`${url}: ${verdict(res)} ${res.text.slice(0, 200)}`);
    const hits = leakedIn(res);
    if (hits.length) problems.push(`${url}: carries ${hits.join(', ')}`);
  }
  assert.deepEqual(problems, []);
});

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

test('within Acme, views null the tiles and tours drop the steps a person may not see (spec §9.3)', async () => {
  assert.deepEqual(await contractorSeesA1(['/api/views', '/api/tours']), []);
});
