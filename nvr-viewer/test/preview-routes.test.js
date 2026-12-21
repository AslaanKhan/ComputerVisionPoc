import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { createStore } from '../src/store.js';
import { CONFIG, readPreviewSettings } from '../src/config.js';
import { createPreviewStore } from '../src/previews/preview-store.js';
import { createLiveFrame, maxGapMs } from '../src/previews/index.js';

const quiet = { info() {}, warn() {}, error() {} };
const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 21);
const jpeg = (tag) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from(tag), Buffer.from([0xff, 0xd9])]);
const media = { status: () => ({ running: true, reason: '', url: '/media' }), target: () => null, registerStream: async () => true };
let on; let off; let nvrId;

const startApp = async (app) => { await new Promise((r) => app.listen(0, '127.0.0.1', r)); return { app, base: `http://127.0.0.1:${app.address().port}` }; };

before(async () => {
  const store = await createStore(path.join(await mkdtemp(path.join(tmpdir(), 'nvr-prev-')), 'nvrs.json'));
  nvrId = (await store.add({ name: 'Shop', vendor: 'hikvision', host: '10.0.0.9', httpPort: 80, rtspPort: 554, username: 'a', password: 'b' })).id;
  const previews = await createPreviewStore({ dir: await mkdtemp(path.join(tmpdir(), 'prev-')) });
  await previews.save(nvrId, 2, T0 + 100 * MIN, jpeg('at 100'));
  await previews.save(nvrId, 2, T0 + 103 * MIN, jpeg('at 103'));
  await previews.save(nvrId, 5, Date.now() - MIN, jpeg('recent'));
  const settings = { enabled: true, everySecs: 150, keepDays: 7, maxMb: 2048 };
  on = await startApp(createApp({ store, service: {}, media, publicDir: CONFIG.publicDir, logger: quiet, previews: { store: previews, settings, scheduler: { status: () => [] } } }));
  off = await startApp(createApp({ store, service: {}, media, publicDir: CONFIG.publicDir, logger: quiet }));
});
after(async () => {
  await new Promise((r) => on.app.close(r));
  await new Promise((r) => off.app.close(r));
});

test('the nearest picture for a camera and time, with the time it was taken', async () => {
  const res = await fetch(`${on.base}/api/nvrs/${nvrId}/previews/2?at=${T0 + 101 * MIN}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  assert.equal(res.headers.get('x-preview-at'), String(T0 + 100 * MIN));
  assert.match(res.headers.get('cache-control'), /private/);
  assert.match(Buffer.from(await res.arrayBuffer()).toString('latin1'), /at 100/);
});

test('a picture near now is not cached: a nearer one may still come', async () => {
  const res = await fetch(`${on.base}/api/nvrs/${nvrId}/previews/5?at=${Date.now()}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('no picture near that time: a plain 404', async () => {
  const res = await fetch(`${on.base}/api/nvrs/${nvrId}/previews/2?at=${T0 + 500 * MIN}`);
  assert.equal(res.status, 404);
  assert.equal((await res.json()).code, 'NO_PREVIEW');
});

test('bad input is refused: time, camera and recorder', async () => {
  assert.equal((await fetch(`${on.base}/api/nvrs/${nvrId}/previews/2?at=abc`)).status, 400);
  assert.equal((await fetch(`${on.base}/api/nvrs/${nvrId}/previews/2`)).status, 400);
  assert.equal((await fetch(`${on.base}/api/nvrs/${nvrId}/previews/0?at=1`)).status, 400);
  assert.equal((await fetch(`${on.base}/api/nvrs/ffffffff/previews/2?at=1`)).status, 404);
});

test('the times a camera has pictures, in a range of at most two days', async () => {
  const body = await (await fetch(`${on.base}/api/nvrs/${nvrId}/previews/2/times?from=${T0}&to=${T0 + 200 * MIN}`)).json();
  assert.deepEqual(body.data.times, [T0 + 100 * MIN, T0 + 103 * MIN]);
  assert.equal((await fetch(`${on.base}/api/nvrs/${nvrId}/previews/2/times?from=0&to=${3 * 24 * 60 * MIN}`)).status, 400);
});

test('the settings say whether pictures are kept; with them off the picture routes say so', async () => {
  const yes = (await (await fetch(`${on.base}/api/previews`)).json()).data;
  assert.equal(yes.enabled, true);
  assert.equal(yes.everySecs, 150);
  assert.equal(yes.files, 3);
  const no = (await (await fetch(`${off.base}/api/previews`)).json()).data;
  assert.equal(no.enabled, false);
  const res = await fetch(`${off.base}/api/nvrs/${nvrId}/previews/2?at=1`);
  assert.equal(res.status, 404);
  assert.equal((await res.json()).code, 'PREVIEWS_OFF');
});

test('NVR_APP_PREVIEWS and its limits', () => {
  const d = readPreviewSettings({}, '/data');
  assert.deepEqual(d, { enabled: false, dir: path.join('/data', 'previews'), everySecs: 150, keepDays: 7, maxMb: 2048 });
  const s = readPreviewSettings({
    NVR_APP_PREVIEWS: '1', NVR_APP_PREVIEWS_EVERY_SECS: '120', NVR_APP_PREVIEWS_DAYS: '14', NVR_APP_PREVIEWS_MAX_MB: '500', NVR_APP_PREVIEWS_DIR: '/x',
  }, '/data');
  assert.deepEqual(s, { enabled: true, dir: '/x', everySecs: 120, keepDays: 14, maxMb: 500 });
  const bad = readPreviewSettings({ NVR_APP_PREVIEWS: 'yes', NVR_APP_PREVIEWS_EVERY_SECS: '5', NVR_APP_PREVIEWS_DAYS: '0', NVR_APP_PREVIEWS_MAX_MB: 'lots' }, '/data');
  assert.deepEqual(bad, { enabled: false, dir: path.join('/data', 'previews'), everySecs: 150, keepDays: 7, maxMb: 2048 });
});

test('a hovered time finds a picture up to three intervals (at least 10 minutes) away', () => {
  assert.equal(maxGapMs(150), 10 * MIN);
  assert.equal(maxGapMs(600), 30 * MIN);
});

test('pictures from live video: only from streams someone is watching, sub stream first', async () => {
  const asked = [];
  const fakeMedia = {
    streamConsumers: async (name) => (name.endsWith('_301') ? 1 : 0),
    frameJpeg: async (name, opts) => { asked.push([name, opts.width]); return jpeg(name); },
  };
  const liveFrame = createLiveFrame(fakeMedia);
  const cam = { cameraNo: 3, main: { id: '301' }, sub: { id: '302' } };
  const out = await liveFrame({ id: '0a1b2c3d' }, cam);
  assert.match(String(out), /nvr_0a1b2c3d_301/);
  assert.deepEqual(asked, [['nvr_0a1b2c3d_301', 320]]);
  const none = createLiveFrame({ streamConsumers: async () => 0, frameJpeg: async () => { throw new Error('must not ask'); } });
  assert.equal(await none({ id: '0a1b2c3d' }, cam), null);
});
