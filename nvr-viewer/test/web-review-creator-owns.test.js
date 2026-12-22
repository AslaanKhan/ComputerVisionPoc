// Review fix (2026-12-22), spec §9.3: whoever made a saved video may stop and delete it, and one's own videos
// are always listed (others need exports.manage); a bookmark's author may edit and delete it (others need
// bookmarks.manage). Bookmarks run on the Postgres repositories bound to the request (scoped-repos.js), as
// the server runs them: the bookmark is looked up inside a read scope, not outside any (NO_SCOPE, a 500).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { guardRoutes } from '../src/web/access.js';
import { bookmarkRoutes } from '../src/web/bookmark-routes.js';
import { clipRoutes } from '../src/web/clip-routes.js';
import { createPgRepositories, REPOSITORY_METHODS } from '../src/repos/index.js';
import { scopedRepositories } from '../src/web/scoped-repos.js';
import { openRepoWorld } from './helpers/pg-repos.js';
import { runInScope } from '../src/web/request-scope.js';

const SHOP = 'ab12cd34';
const DENIED = Object.freeze({ allow: false, code: 'PERMISSION_DENIED', status: 403 });
const NOT_FOUND = Object.freeze({ allow: false, code: 'NOT_FOUND', status: 404 });
const silent = { info() {}, warn() {}, error() {} };
const ANN = randomUUID();
const BO = randomUUID();
const BOSS = randomUUID();

let world; let org; let repos;
before(async () => {
  world = await openRepoWorld();
  const a = await world.makeOrg('org-owns');
  org = a.org;
  await world.seedRecorder(a.org, a.site, SHOP);
  const roots = createPgRepositories({ db: world.t.db, system: world.t.systemFor('src/repos/recorders.pg.js'), orgKeys: world.orgKeys, logger: silent });
  repos = scopedRepositories(roots, REPOSITORY_METHODS);
});
after(() => world.t.close());

/** A signed-in user of the org who holds `perms` everywhere in it. */
const userContexts = (userId, perms) => ({
  forRequest: async () => Object.freeze({
    principal: Object.freeze({ kind: 'user', userId, sessionId: `s-${userId}` }), snap: { org: { id: org }, entitlements: null },
    requestId: randomUUID(), ip: '127.0.0.1', policyVersion: 'v',
    // As can() does: no resource (an unknown id) is NOT_FOUND, so a bad id never reveals anything.
    can: (perm, ref) => (ref === null ? NOT_FOUND : perms.includes(perm) ? { allow: true, obligations: {} } : DENIED),
  }),
});

function fakeRes() {
  const res = new EventEmitter();
  Object.assign(res, {
    statusCode: 0, body: null, headersSent: false,
    setHeader() {}, writeHead(status) { this.statusCode = status; this.headersSent = true; },
    end(text) { if (!this.headersSent) this.writeHead(200); this.body = text ? JSON.parse(text) : null; },
  });
  return res;
}
const request = (body) => Object.assign(body === undefined ? new EventEmitter() : Readable.from([Buffer.from(JSON.stringify(body))]),
  { headers: body === undefined ? {} : { 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' } });

async function call(routes, contexts, method, path, body) {
  const url = new URL(`http://localhost${path}`);
  const guarded = guardRoutes(routes, { contexts });
  const route = guarded.find((r) => r.method === method && r.pattern.test(url.pathname));
  assert.ok(route, `${method} ${path}`);
  const res = fakeRes();
  await route.handler({ req: request(body), res, url, params: route.pattern.exec(url.pathname).groups ?? {} });
  return res;
}

const store = { get: async (id) => (id === SHOP ? { id: SHOP, name: 'Shop', vendor: 'hikvision' } : null), list: async () => [] };

test('a bookmark\'s author edits and deletes it; others need bookmarks.manage (Postgres, request-bound)', async () => {
  const routes = bookmarkRoutes({ store, bookmarks: repos.bookmarks });
  const writer = ['bookmarks.read', 'bookmarks.write'];
  const made = await call(routes, userContexts(ANN, writer), 'POST', '/api/bookmarks',
    { nvrId: SHOP, cameraNo: 1, start: '2026-12-21T10:00:00', note: 'Van' });
  assert.equal(made.statusCode, 201, JSON.stringify(made.body));
  const id = made.body.data.id;

  const bo = await call(routes, userContexts(BO, writer), 'PUT', `/api/bookmarks/${id}`, { note: 'Not mine' });
  assert.equal(bo.statusCode, 403, JSON.stringify(bo.body));
  const ann = await call(routes, userContexts(ANN, writer), 'PUT', `/api/bookmarks/${id}`, { note: 'Van at the gate' });
  assert.equal(ann.statusCode, 200, JSON.stringify(ann.body));
  assert.equal(ann.body.data.note, 'Van at the gate');
  const boss = await call(routes, userContexts(BOSS, [...writer, 'bookmarks.manage']), 'PUT', `/api/bookmarks/${id}`, { note: 'Checked' });
  assert.equal(boss.statusCode, 200, JSON.stringify(boss.body));
  assert.equal((await call(routes, userContexts(BO, writer), 'DELETE', `/api/bookmarks/${id}`)).statusCode, 403);
  assert.equal((await call(routes, userContexts(ANN, writer), 'DELETE', `/api/bookmarks/${id}`)).statusCode, 200);
  assert.equal((await call(routes, userContexts(ANN, writer), 'DELETE', `/api/bookmarks/${id}`)).statusCode, 404);
});

/** A clip manager with no ffmpeg: clips are rows in a map. */
function fakeClips() {
  const all = new Map();
  let n = 0;
  return {
    available: async () => ({ available: true }),
    running: () => [...all.values()].filter((c) => c.state === 'recording'),
    start: async (o) => {
      n += 1;
      const clip = { id: `${o.kind}_${o.nvrId}_${o.source}_20261222T10000${n}_abcde${n}`, kind: o.kind, nvrId: o.nvrId, source: o.source, state: 'recording' };
      all.set(clip.id, clip);
      return { ...clip };
    },
    stop: async (id) => { const c = all.get(id); if (!c) return null; all.set(id, { ...c, state: 'done' }); return { ...c, state: 'done' }; },
    status: async (id) => all.get(id) ?? null,
    list: async () => [...all.values()],
    remove: async (id) => all.delete(id),
    file: async () => null,
  };
}

test('whoever started a live clip stops and deletes it and always sees it listed; others need exports.manage', async () => {
  const routes = clipRoutes({ store, service: {}, clips: fakeClips(), ensureStream: async () => true, notes: repos.exportNotes });
  const recorder = ['clips.record']; // no exports.read: a guard who may record, not browse saved videos
  const made = await call(routes, userContexts(ANN, recorder), 'POST', `/api/nvrs/${SHOP}/clips`, { streamId: '101' });
  assert.equal(made.statusCode, 201, JSON.stringify(made.body));
  const id = made.body.data.id;

  const listed = await call(routes, userContexts(ANN, recorder), 'GET', '/api/clips');
  assert.equal(listed.statusCode, 200, JSON.stringify(listed.body));
  assert.deepEqual(listed.body.data.clips.map((c) => c.id), [id], 'one\'s own clips are always listed');
  const othersList = await call(routes, userContexts(BO, recorder), 'GET', '/api/clips');
  assert.deepEqual(othersList.body.data.clips, [], 'not someone else\'s');

  const reader = ['exports.read'];
  assert.equal((await call(routes, userContexts(BO, reader), 'POST', `/api/clips/${id}/stop`)).statusCode, 403);
  const stopped = await call(routes, userContexts(ANN, recorder), 'POST', `/api/clips/${id}/stop`);
  assert.equal(stopped.statusCode, 200, JSON.stringify(stopped.body));
  assert.equal((await call(routes, userContexts(BO, reader), 'DELETE', `/api/clips/${id}`)).statusCode, 403);
  const manager = await call(routes, userContexts(BOSS, ['exports.read', 'exports.manage']), 'DELETE', `/api/clips/${id}`);
  assert.equal(manager.statusCode, 200, JSON.stringify(manager.body));
});

test('the creator deletes their own clip too', async () => {
  const routes = clipRoutes({ store, service: {}, clips: fakeClips(), ensureStream: async () => true, notes: repos.exportNotes });
  const made = await call(routes, userContexts(ANN, ['clips.record', 'exports.read']), 'POST', `/api/nvrs/${SHOP}/clips`, { streamId: '201' });
  const id = made.body.data.id;
  await call(routes, userContexts(ANN, ['clips.record']), 'POST', `/api/clips/${id}/stop`);
  const gone = await call(routes, userContexts(ANN, ['clips.record']), 'DELETE', `/api/clips/${id}`);
  assert.equal(gone.statusCode, 200, JSON.stringify(gone.body));
});

test('a saved recording\'s maker is kept with its note: after a restart they still see and delete it', async () => {
  const id = `rec_${SHOP}_101_20261221T100000_fedcba`;
  // The note the export wrote when it started, as the request that made it (Ann's write scope).
  await runInScope({ scope: { orgIds: [org], writeOrgId: org, userId: ANN }, entitlements: null }, () => repos.exportNotes.note(id,
    { cameraNo: 1, start: '2026-12-21T10:00:00', end: '2026-12-21T10:05:00', recorderName: 'Shop' }, { onlyNew: true, createdBy: ANN }));
  // A fresh process: the clip is a file on disk, the routes remember no maker.
  const clips = fakeClips();
  clips.list = async () => [{ id, kind: 'rec', nvrId: SHOP, source: 1, state: 'done' }];
  clips.status = async (x) => (x === id ? { id, kind: 'rec', state: 'done' } : null);
  clips.remove = async (x) => x === id;
  const routes = clipRoutes({ store, service: {}, clips, ensureStream: async () => true, notes: repos.exportNotes });
  const maker = ['exports.create', 'playback.view'];
  const listed = await call(routes, userContexts(ANN, maker), 'GET', '/api/clips');
  assert.deepEqual(listed.body.data.clips.map((c) => c.id), [id]);
  assert.deepEqual((await call(routes, userContexts(BO, maker), 'GET', '/api/clips')).body.data.clips, []);
  assert.equal((await call(routes, userContexts(BO, maker), 'DELETE', `/api/clips/${id}`)).statusCode, 403);
  const gone = await call(routes, userContexts(ANN, maker), 'DELETE', `/api/clips/${id}`);
  assert.equal(gone.statusCode, 200, JSON.stringify(gone.body));
});
