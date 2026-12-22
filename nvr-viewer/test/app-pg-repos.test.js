// The app's routes on the Postgres repositories (PGlite): createApp with every repository bound to one
// org's scope, as the request binding will give them. Proves the routes await what the repositories
// answer (Postgres answers promises) and map the database's refusals: the recorder limit (409
// LIMIT_REACHED), a stale list save (409 STALE) and the views limit.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { createNvrService } from '../src/nvr-service.js';
import { bindScope, createPgRepositories } from '../src/repos/index.js';
import { CONFIG } from '../src/config.js';
import { entitlementsOf, openRepoWorld, UNLIMITED } from './helpers/pg-repos.js';

const silent = { info() {}, warn() {}, error() {} };
const media = { status: () => ({ running: false, reason: 'off', url: '/media' }), target: () => null, registerStream: async () => true };
const RECORDER = Object.freeze({ name: 'Shop', host: '10.20.30.40', vendor: 'hikvision', username: 'admin', password: 'pw' });
const VIEW = Object.freeze({ id: 'shop', name: 'Shop floor', layout: 4, tiles: [null, null, null, null] });
const JSON_BODY = { 'Content-Type': 'application/json' };

let world; let server; let base;

/** A plan of 2 recorders and 1 view; the legacy snapshot of each request (unlimited) is set aside here. */
const PLAN = entitlementsOf({ 'limit.recorders': 2, 'limit.views': 1 });
const withPlan = (repo, method) => ({ ...repo, [method]: (value, opts = {}) => repo[method](value, { ...opts, entitlements: PLAN }) });

before(async () => {
  world = await openRepoWorld();
  const a = await world.makeOrg('org-a');
  const roots = createPgRepositories({
    db: world.t.db, system: world.t.systemFor('src/repos/recorders.pg.js'), orgKeys: world.orgKeys, logger: silent,
  });
  const repos = bindScope(roots, world.scopeOf(a.org), { entitlements: UNLIMITED });
  server = createApp({
    store: withPlan(repos.recorders, 'add'), views: withPlan(repos.views, 'replace'), tours: repos.tours,
    bookmarks: repos.bookmarks, exportNotes: repos.exportNotes,
    service: createNvrService({ timeoutMs: 2000 }), media, publicDir: CONFIG.publicDir, logger: silent,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await world.t.close();
});

const call = async (method, url, body, headers = JSON_BODY) => {
  const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, etag: res.headers.get('etag'), body: await res.json() };
};

test('recorders are added, listed, read, edited and removed through the Postgres repository', async () => {
  // Act
  const added = await call('POST', '/api/nvrs', RECORDER);
  const listed = await call('GET', '/api/nvrs');
  const edited = await call('PUT', `/api/nvrs/${added.body.data.id}`, { ...RECORDER, name: 'Shop front' });
  const diagnostics = await call('GET', '/api/diagnostics');
  const removed = await call('DELETE', `/api/nvrs/${added.body.data.id}`);

  // Assert
  assert.equal(added.status, 201);
  assert.match(added.body.data.id, /^[a-f0-9]{8}$/);
  assert.equal(added.body.data.password, undefined, 'the password is never sent back');
  assert.deepEqual(listed.body.data.map((n) => n.name), ['Shop']);
  assert.equal(edited.status, 200);
  assert.equal(edited.body.data.name, 'Shop front');
  assert.equal(diagnostics.body.data.recorders, 1);
  assert.equal(removed.status, 200);
  assert.deepEqual((await call('GET', '/api/nvrs')).body.data, []);
  assert.equal((await call('GET', `/api/nvrs/${added.body.data.id}/live-problem/101`)).status, 404);
});

test('adding a recorder past the plan\'s limit is answered 409 LIMIT_REACHED', async () => {
  // Arrange
  const first = await call('POST', '/api/nvrs', { ...RECORDER, name: 'One' });
  const second = await call('POST', '/api/nvrs', { ...RECORDER, name: 'Two', host: '10.20.30.41' });

  // Act
  const third = await call('POST', '/api/nvrs', { ...RECORDER, name: 'Three', host: '10.20.30.42' });

  // Assert
  assert.deepEqual([first.status, second.status], [201, 201]);
  assert.equal(third.status, 409);
  assert.equal(third.body.code, 'LIMIT_REACHED');
  assert.deepEqual(third.body.details, { limit: 2, used: 2 });
  await call('DELETE', `/api/nvrs/${first.body.data.id}`);
  await call('DELETE', `/api/nvrs/${second.body.data.id}`);
});

test('views keep their version in Postgres: a stale save is 409 STALE, a view past the limit 409 LIMIT_REACHED', async () => {
  // Arrange
  const start = await call('GET', '/api/views');

  // Act
  const saved = await call('PUT', '/api/views', { views: [VIEW] }, { ...JSON_BODY, 'If-Match': start.etag });
  const stale = await call('PUT', '/api/views', { views: [] }, { ...JSON_BODY, 'If-Match': start.etag });
  const tooMany = await call('PUT', '/api/views', { views: [VIEW, { ...VIEW, id: 'yard', name: 'Yard' }] }, { ...JSON_BODY, 'If-Match': saved.etag });

  // Assert
  assert.deepEqual(start.body.data, { views: [], version: 1 });
  assert.equal(saved.status, 200);
  assert.equal(saved.etag, '"2"');
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'STALE');
  assert.equal(tooMany.status, 409);
  assert.equal(tooMany.body.code, 'LIMIT_REACHED');
  assert.deepEqual((await call('GET', '/api/views')).body.data.views.map((v) => v.id), ['shop']);
});

test('tours and bookmarks answer from Postgres', async () => {
  // Arrange
  const nvr = (await call('POST', '/api/nvrs', RECORDER)).body.data;

  // Act
  const tours = await call('GET', '/api/tours');
  const made = await call('POST', '/api/bookmarks', { nvrId: nvr.id, cameraNo: 3, start: '2026-12-21T10:15:00', note: 'Van at the gate' });
  const listed = await call('GET', `/api/bookmarks?nvrId=${nvr.id}`);
  const unknown = await call('POST', '/api/bookmarks', { nvrId: 'ffffffff', cameraNo: 3, start: '2026-12-21T10:15:00' });

  // Assert
  assert.deepEqual(tours.body.data, { tours: [], version: 1 });
  assert.equal(made.status, 201);
  assert.deepEqual(listed.body.data.bookmarks.map((b) => b.note), ['Van at the gate']);
  assert.equal(unknown.status, 404);
  await call('DELETE', `/api/nvrs/${nvr.id}`);
});
