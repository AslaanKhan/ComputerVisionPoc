// Review fix (2026-12-22), part 5: a live clip is a row in app.clips in Postgres mode, as an export is. The
// row says which camera it was taken from (a guest link to it is checked against that camera) and who made
// it (they still see and delete it after a restart). Its times are on the recorder's clock; its end and
// length are filled in when the clip is kept.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { AsyncResource } from 'node:async_hooks';
import { guardRoutes } from '../src/web/access.js';
import { clipRoutes } from '../src/web/clip-routes.js';
import { createPgRepositories, REPOSITORY_METHODS } from '../src/repos/index.js';
import { scopedRepositories } from '../src/web/scoped-repos.js';
import { cameraRefsOf } from '../src/tenancy/share-link-rows.js';
import { openRepoWorld } from './helpers/pg-repos.js';
import { clockSecondsAt, formatClock } from '../src/recordings/clock.js';

const SHOP = 'ab12cd34';
const DENIED = Object.freeze({ allow: false, code: 'PERMISSION_DENIED', status: 403 });
const NOT_FOUND = Object.freeze({ allow: false, code: 'NOT_FOUND', status: 404 });
const silent = { info() {}, warn() {}, error() {} };
const ANN = randomUUID();
const BO = randomUUID();
// The site has no time zone here, so the recorder's clock is this server's own.
const STARTED_MS = Date.UTC(2026, 11, 22, 10, 0, 0);
const CLIP_MAX_SECS = 300;
const clockAt = (ms, plusSecs = 0) => formatClock(Math.floor(clockSecondsAt(ms)) + plusSecs);

let world; let org; let repos;
before(async () => {
  world = await openRepoWorld();
  const a = await world.makeOrg('org-live-row');
  org = a.org;
  await world.seedRecorder(a.org, a.site, SHOP);
  const roots = createPgRepositories({ db: world.t.db, system: world.t.systemFor('src/repos/recorders.pg.js'), orgKeys: world.orgKeys, logger: silent });
  repos = scopedRepositories(roots, REPOSITORY_METHODS);
});
after(() => world.t.close());

const userContexts = (userId, perms) => ({
  forRequest: async () => Object.freeze({
    principal: Object.freeze({ kind: 'user', userId, sessionId: `s-${userId}` }), snap: { org: { id: org }, entitlements: null },
    requestId: randomUUID(), ip: '127.0.0.1', policyVersion: 'v',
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
  const route = guardRoutes(routes, { contexts }).find((r) => r.method === method && r.pattern.test(url.pathname));
  assert.ok(route, `${method} ${path}`);
  const res = fakeRes();
  await route.handler({ req: request(body), res, url, params: route.pattern.exec(url.pathname).groups ?? {} });
  return res;
}

const store = { get: async (id) => (id === SHOP ? { id: SHOP, name: 'Shop', vendor: 'hikvision' } : null), list: async () => [] };

/**
 * A clip manager with no ffmpeg; `end(id, secs)` ends a clip as ffmpeg would, calling its onEnd in the
 * request's scope (a spawned ffmpeg's exit runs in the context it was started from).
 */
function fakeClips() {
  const all = new Map();
  return {
    available: async () => ({ available: true }),
    running: () => [...all.values()].filter((c) => c.state === 'recording').map((c) => c.view),
    start: async (o) => {
      const id = `${o.kind}_${o.nvrId}_${o.source}_${o.stamp}_abcdef`;
      const view = { id, kind: o.kind, nvrId: o.nvrId, source: Number(o.source), state: 'recording', startedAt: STARTED_MS };
      all.set(id, { view, onEnd: o.onEnd && AsyncResource.bind(o.onEnd), state: 'recording' });
      return { ...view };
    },
    end: async (id, secs) => {
      const c = all.get(id);
      const view = { ...c.view, state: 'done', endedAt: STARTED_MS + secs * 1000, size: 1000 };
      all.set(id, { ...c, view, state: 'done' });
      await c.onEnd?.(view);
    },
    stop: async () => null,
    status: async (id) => all.get(id)?.view ?? null,
    list: async () => [...all.values()].map((c) => c.view),
    remove: async (id) => all.delete(id),
    file: async () => null,
  };
}

/** The clip's row, read in the org. */
async function rowOf(id) {
  return world.t.db.tenant({ orgIds: [org], writeOrgId: org, userId: ANN }, async (q) => (await q.query(
    `select kind, camera_no, state, created_by::text as created_by, contained_secs,
       to_char(start_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') as start_at,
       to_char(end_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') as end_at
     from app.clips where id = $1`, [id])).rows[0] ?? null);
}

test('a live clip gets its row: camera, maker and clock times, then its length once kept', async () => {
  const clips = fakeClips();
  const routes = clipRoutes({ store, service: {}, clips, ensureStream: async () => true, notes: repos.exportNotes,
    now: () => STARTED_MS, clipMaxSecs: CLIP_MAX_SECS });
  const made = await call(routes, userContexts(ANN, ['clips.record']), 'POST', `/api/nvrs/${SHOP}/clips`, { streamId: '201' });
  assert.equal(made.statusCode, 201, JSON.stringify(made.body));
  const id = made.body.data.id;

  const saving = await rowOf(id);
  assert.ok(saving, 'the live clip has a row');
  assert.deepEqual({ ...saving }, {
    kind: 'live', camera_no: 2, state: 'saving', created_by: ANN, contained_secs: null,
    start_at: clockAt(STARTED_MS), end_at: clockAt(STARTED_MS, CLIP_MAX_SECS),
  });

  // A guest link to it resolves to the camera it was taken from (the share check reads this).
  const refs = await world.t.db.tenant({ orgIds: [org], writeOrgId: org, userId: ANN }, (q) => cameraRefsOf(q, org, 'clip', id));
  assert.deepEqual(refs, [{ type: 'camera', orgId: org, recorderId: SHOP, cameraNo: 2 }]);

  // The clip ends after 42 s, inside a request as the route ends it (the onEnd keeps the request's scope).
  await clips.end(id, 42);
  const done = await rowOf(id);
  assert.equal(done.state, 'done');
  assert.equal(Number(done.contained_secs), 42);
  assert.equal(done.end_at, clockAt(STARTED_MS, 42));
  assert.equal(done.created_by, ANN, 'the maker is kept');
});

test('after a restart the maker of a live clip still sees and deletes it; others do not', async () => {
  const first = fakeClips();
  const before = clipRoutes({ store, service: {}, clips: first, ensureStream: async () => true, notes: repos.exportNotes,
    now: () => STARTED_MS + 60_000, clipMaxSecs: CLIP_MAX_SECS });
  const made = await call(before, userContexts(ANN, ['clips.record']), 'POST', `/api/nvrs/${SHOP}/clips`, { streamId: '101' });
  const id = made.body.data.id;
  await first.end(id, 10);

  // A fresh process: the clip is a file on disk, the routes remember no maker.
  const clips = fakeClips();
  clips.list = async () => [{ id, kind: 'live', nvrId: SHOP, source: 101, state: 'done' }];
  clips.status = async (x) => (x === id ? { id, kind: 'live', state: 'done' } : null);
  clips.remove = async (x) => x === id;
  const routes = clipRoutes({ store, service: {}, clips, ensureStream: async () => true, notes: repos.exportNotes });
  const recorder = ['clips.record'];
  assert.deepEqual((await call(routes, userContexts(ANN, recorder), 'GET', '/api/clips')).body.data.clips.map((c) => c.id), [id]);
  assert.deepEqual((await call(routes, userContexts(BO, recorder), 'GET', '/api/clips')).body.data.clips, []);
  assert.equal((await call(routes, userContexts(BO, recorder), 'DELETE', `/api/clips/${id}`)).statusCode, 403);
  assert.equal((await call(routes, userContexts(ANN, recorder), 'DELETE', `/api/clips/${id}`)).statusCode, 200);
});
