import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { createStore } from '../src/store.js';
import { createNvrService } from '../src/nvr-service.js';
import { createViewStore } from '../src/views.js';
import { autoConnectStatus } from '../src/web/routes.js';
import { CONFIG } from '../src/config.js';

const silentLogger = { info() {}, warn() {}, error() {} };
const media = { status: () => ({ running: false, reason: 'off', url: '/media' }), target: () => null, registerStream: async () => true };
let server; let base; let viewsFile;

before(async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-views-api-'));
  viewsFile = path.join(dir, 'views.json');
  server = createApp({
    store: await createStore(path.join(dir, 'nvrs.json')),
    service: createNvrService({ timeoutMs: 2000 }),
    media,
    views: await createViewStore(viewsFile, { logger: silentLogger }),
    autoConnectPort: 7000,
    publicDir: CONFIG.publicDir,
    logger: silentLogger,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

const send = async (method, url, { body, headers = {} } = {}) => {
  const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
const putViews = (views, headers = { 'Content-Type': 'application/json' }) => send('PUT', '/api/views', { body: { views }, headers });

const VIEW = Object.freeze({ id: 'shop', name: 'Shop floor', layout: 4, tiles: [{ nvrId: '0a1b2c3d', cameraNo: 1 }, null, null, { nvrId: 'deadbeef', cameraNo: 12 }] });

test('GET /api/views starts empty', async () => {
  const { status, body } = await send('GET', '/api/views');
  assert.equal(status, 200);
  assert.deepEqual(body, { success: true, data: { views: [], version: 1 }, error: null });
});

test('PUT /api/views replaces the list, sets updatedAt and persists it', async () => {
  const saved = await putViews([VIEW]);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.success, true);
  const [view] = saved.body.data.views;
  assert.deepEqual({ ...view, updatedAt: undefined }, { ...VIEW, updatedAt: undefined });
  assert.ok(!Number.isNaN(Date.parse(view.updatedAt)));

  assert.deepEqual((await send('GET', '/api/views')).body.data.views, [view]);
  assert.deepEqual(JSON.parse(await readFile(viewsFile, 'utf8')).views, [view]);

  const cleared = await putViews([]);
  assert.deepEqual(cleared.body.data.views, []);
});

test('PUT /api/views rejects invalid views with details and keeps the old list', async () => {
  await putViews([VIEW]);
  const bad = await putViews([{ ...VIEW, layout: 9 }]);
  assert.equal(bad.status, 400);
  assert.equal(bad.body.success, false);
  assert.equal(bad.body.code, 'VALIDATION');
  assert.match(bad.body.error, /couldn't be saved/);
  // §12.9: the standard shape, one {path, message} per problem.
  const { issues } = bad.body.details;
  assert.ok(issues.length > 0);
  assert.ok(issues.some((i) => /^views\.0\.tiles/.test(i.path)), JSON.stringify(issues));
  assert.ok(issues.every((i) => typeof i.message === 'string' && i.message));
  assert.equal((await send('GET', '/api/views')).body.data.views.length, 1);
});

test('PUT /api/views follows the same request guard as other writes', async () => {
  assert.equal((await putViews([VIEW], { 'Content-Type': 'text/plain' })).status, 415);
  const cross = await putViews([VIEW], { 'Content-Type': 'application/json', Origin: 'https://evil.example' });
  assert.equal(cross.status, 403);
  assert.equal(cross.body.code, 'CROSS_ORIGIN');
  assert.equal((await putViews([VIEW], { 'Content-Type': 'application/json', Origin: base })).status, 200);
});

test('PUT /api/views with If-Match saves only on the current version; an older one is 409 STALE', async () => {
  // Arrange
  const json = { 'Content-Type': 'application/json' };
  const res = await fetch(`${base}/api/views`);
  const { version } = (await res.json()).data;
  assert.equal(res.headers.get('etag'), `"${version}"`);

  // Act
  const first = await putViews([VIEW], { ...json, 'If-Match': `"${version}"` });
  const second = await putViews([], { ...json, 'If-Match': `"${version}"` });
  const garbled = await putViews([], { ...json, 'If-Match': 'yesterday' });

  // Assert
  assert.equal(first.status, 200);
  assert.equal(first.body.data.version, version + 1);
  assert.equal(second.status, 409);
  assert.equal(second.body.code, 'STALE');
  assert.equal(second.body.version, version + 1);
  assert.match(second.body.error, /Someone else changed the views/);
  assert.equal(garbled.status, 400);
  assert.equal((await send('GET', '/api/views')).body.data.views.length, 1, 'the stale save changed nothing');
});

test('GET /api/status reports Auto Connect alongside the media server', async () => {
  const { body } = await send('GET', '/api/status');
  assert.deepEqual(body.data.autoConnect, { enabled: true, port: 7000 });
  assert.equal(body.data.media.running, false);
});

test('autoConnectStatus treats 0 or a missing port as off', () => {
  assert.deepEqual(autoConnectStatus(0), { enabled: false, port: null });
  assert.deepEqual(autoConnectStatus(undefined), { enabled: false, port: null });
  assert.deepEqual(autoConnectStatus(7000), { enabled: true, port: 7000 });
});
