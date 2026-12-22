import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { createStore } from '../src/store.js';
import { createNvrService } from '../src/nvr-service.js';
import { createViewStore } from '../src/views.js';
import { createTourStore, missingTargets, stampTours, validateTours } from '../src/tours.js';
import { CONFIG } from '../src/config.js';

const silentLogger = { info() {}, warn() {}, error() {} };
const media = { status: () => ({ running: false, reason: 'off', url: '/media' }), target: () => null, registerStream: async () => true };
const TOUR = Object.freeze({ id: 'night-1a2b', name: 'Night watch', secs: 15, skipOffline: true, steps: [{ kind: 'view', id: 'all' }] });

test('validateTours: accepts a good list and fills in skipOffline', () => {
  const { ok, value } = validateTours({ tours: [{ ...TOUR, skipOffline: undefined }] });
  assert.equal(ok, true);
  assert.equal(value[0].skipOffline, true);
  assert.ok(Object.isFrozen(value[0].steps));
});

test('validateTours: refuses bad ids, names, times, steps and duplicates', () => {
  const bad = (tours) => validateTours({ tours });
  assert.equal(bad([{ ...TOUR, id: 'Bad Id' }]).ok, false);
  assert.equal(bad([{ ...TOUR, name: '<b>x</b>' }]).ok, false);
  assert.equal(bad([{ ...TOUR, name: '  ' }]).ok, false);
  assert.equal(bad([{ ...TOUR, secs: 2 }]).ok, false);
  assert.equal(bad([{ ...TOUR, secs: 10.5 }]).ok, false);
  assert.equal(bad([{ ...TOUR, steps: [] }]).ok, false);
  assert.equal(bad([{ ...TOUR, steps: [{ kind: 'camera', id: 'x' }] }]).ok, false);
  assert.equal(bad([{ ...TOUR, steps: [{ kind: 'recorder', id: 'nothex!!' }] }]).ok, false);
  assert.equal(bad([{ ...TOUR, extra: 1 }]).ok, false);
  assert.equal(bad([TOUR, TOUR]).ok, false);
  const errors = bad([{ ...TOUR, secs: 1000 }]).errors;
  assert.match(errors[0], /^tours\.0\.secs: must be 600 seconds or less$/);
  assert.deepEqual(bad([{ ...TOUR, secs: 1000 }]).issues, [{ path: 'tours.0.secs', message: 'Must be 600 seconds or less.' }]);
  assert.equal(validateTours(null).ok, false);
});

test('missingTargets: only new or changed tours must point at things that exist', () => {
  const known = { hasView: (id) => id === 'shop', hasRecorder: (id) => id === '0a1b2c3d' };
  const good = { ...TOUR, steps: [{ kind: 'view', id: 'all' }, { kind: 'view', id: 'shop' }, { kind: 'recorder', id: '0a1b2c3d' }] };
  assert.deepEqual(missingTargets([good], [], known), []);
  const gone = { ...TOUR, steps: [{ kind: 'view', id: 'yard' }, { kind: 'recorder', id: 'deadbeef' }] };
  assert.deepEqual(missingTargets([gone], [], known), [
    { path: 'tours.0.steps.0', message: 'That saved view does not exist any more.' },
    { path: 'tours.0.steps.1', message: 'That recorder is not in this app any more.' },
  ]);
  // Saved before the view was deleted, and not changed now: kept (the step is skipped when it plays).
  assert.deepEqual(missingTargets([gone], [gone], known), []);
});

test('stampTours keeps the time of unchanged tours', () => {
  const first = stampTours([TOUR], [], '2026-12-22T10:00:00.000Z');
  assert.equal(stampTours([TOUR], first, '2026-12-22T11:00:00.000Z')[0].updatedAt, '2026-12-22T10:00:00.000Z');
  assert.equal(stampTours([{ ...TOUR, secs: 30 }], first, '2026-12-22T11:00:00.000Z')[0].updatedAt, '2026-12-22T11:00:00.000Z');
});

test('tour store: saves atomically, reads back, sets a damaged file aside', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-tours-'));
  const file = path.join(dir, 'tours.json');
  const store = await createTourStore(file, { logger: silentLogger });
  assert.deepEqual(store.list(), []);
  await store.replace([TOUR]);
  assert.equal((await createTourStore(file, { logger: silentLogger })).list()[0].name, 'Night watch');
  await writeFile(file, '{"tours": [{"id": 5}]}');
  const warnings = [];
  const damaged = await createTourStore(file, { logger: { ...silentLogger, warn: (m) => warnings.push(m) } });
  assert.deepEqual(damaged.list(), []);
  assert.match(await readFile(`${file}.bad`, 'utf8'), /"id": 5/);
  assert.equal(warnings.length, 1);
});

let server; let base; let store;
before(async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-tours-api-'));
  store = await createStore(path.join(dir, 'nvrs.json'));
  const views = await createViewStore(path.join(dir, 'views.json'), { logger: silentLogger });
  await views.replace([{ id: 'shop', name: 'Shop', layout: 4, tiles: [null, null, null, null] }]);
  server = createApp({
    store, service: createNvrService({ timeoutMs: 2000 }), media, views, publicDir: CONFIG.publicDir, logger: silentLogger,
    tours: await createTourStore(path.join(dir, 'tours.json'), { logger: silentLogger }),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

const send = async (method, url, body) => {
  const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};

test('GET /api/tours starts empty; PUT saves and stamps', async () => {
  assert.deepEqual((await send('GET', '/api/tours')).body.data, { tours: [], version: 1 });
  const saved = await send('PUT', '/api/tours', { tours: [{ ...TOUR, steps: [{ kind: 'view', id: 'shop' }, { kind: 'view', id: 'all' }] }] });
  assert.equal(saved.status, 200);
  assert.ok(saved.body.data.tours[0].updatedAt);
  assert.equal((await send('GET', '/api/tours')).body.data.tours[0].steps.length, 2);
});

test('PUT /api/tours refuses a malformed body and steps that point at nothing', async () => {
  const malformed = await send('PUT', '/api/tours', { tours: [{ ...TOUR, secs: 'soon' }] });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.code, 'VALIDATION');
  assert.equal(malformed.body.details.issues[0].path, 'tours.0.secs');
  const missing = await send('PUT', '/api/tours', { tours: [{ ...TOUR, steps: [{ kind: 'recorder', id: 'deadbeef' }] }] });
  assert.equal(missing.status, 400);
  assert.deepEqual(missing.body.details.issues, [{ path: 'tours.0.steps.0', message: 'That recorder is not in this app any more.' }]);
  assert.equal((await send('PUT', '/api/tours', { nope: true })).status, 400);
});

test('PUT /api/tours with an old If-Match is 409 STALE and changes nothing', async () => {
  const { version } = (await send('GET', '/api/tours')).body.data;
  const put = (tours, v) => fetch(`${base}/api/tours`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': `"${v}"` }, body: JSON.stringify({ tours }),
  });
  assert.equal((await put([{ ...TOUR, id: 'first' }], version)).status, 200);
  const stale = await put([], version);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'STALE');
  assert.deepEqual((await send('GET', '/api/tours')).body.data.tours.map((t) => t.id), ['first']);
});

test('/api/tours says when tours are not set up', async () => {
  const app = createApp({ store, service: createNvrService({ timeoutMs: 2000 }), media, publicDir: CONFIG.publicDir, logger: silentLogger });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${app.address().port}/api/tours`);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, 'NOT_SET_UP');
  } finally {
    await new Promise((r) => app.close(r));
  }
});
