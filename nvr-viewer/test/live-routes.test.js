import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { createStore } from '../src/store.js';
import { createLiveStats } from '../src/media/live-stats.js';
import { readFastProbe, readWarmSecs } from '../src/config.js';
import { buildGo2rtcConfig } from '../src/media/go2rtc.js';
import { CONFIG } from '../src/config.js';

const quiet = { info() {}, warn() {}, error() {} };
let server; let base; let nvrId;

before(async () => {
  const store = await createStore(path.join(await mkdtemp(path.join(tmpdir(), 'nvr-live-')), 'nvrs.json'));
  nvrId = (await store.add({ name: 'Shop', vendor: 'hikvision', host: '10.0.0.9', httpPort: 80, rtspPort: 554, username: 'a', password: 'b' })).id;
  const media = { status: () => ({ running: true, reason: '', url: '/media' }), target: () => null, registerStream: async () => true };
  server = createApp({ store, service: {}, media, publicDir: CONFIG.publicDir, logger: quiet, liveStats: createLiveStats({ logger: quiet }) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((r) => server.close(r)); });

const post = (body) => fetch(`${base}/api/live-stats`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

test('the browser reports a tile\'s first picture; the stats name the recorder, camera and quality', async () => {
  const res = await post({ stream: `nvr_${nvrId}_302`, firstFrameMs: 2400 });
  assert.equal(res.status, 200);
  await post({ stream: `nvr_${nvrId}_302`, bufferMs: 900 });
  const body = await (await fetch(`${base}/api/live-stats`)).json();
  assert.equal(body.success, true);
  const row = body.data.streams.find((r) => r.stream === `nvr_${nvrId}_302`);
  assert.equal(row.recorder, 'Shop');
  assert.equal(row.cameraNo, 3);
  assert.equal(row.quality, 'sub');
  assert.equal(row.browserMs.last, 2400);
  assert.equal(row.bufferMs.last, 900);
  assert.deepEqual(body.data.warm, { holdSecs: 0, held: [] });
});

test('reports are checked at the door', async () => {
  assert.equal((await post({ stream: 'exec:calc', firstFrameMs: 1 })).status, 400);
  assert.equal((await post({ stream: `nvr_${nvrId}_302`, firstFrameMs: -5 })).status, 400);
  assert.equal((await post({ stream: 'nvr_ffffffff_302', firstFrameMs: 5 })).status, 404, 'unknown recorder');
});

test('NVR_APP_WARM_SECS: 30 s by default, 0 turns holding off, at most 300', () => {
  assert.equal(readWarmSecs(undefined), 30);
  assert.equal(readWarmSecs(''), 30);
  assert.equal(readWarmSecs('0'), 0);
  assert.equal(readWarmSecs('120'), 120);
  assert.equal(readWarmSecs('301'), 30);
  assert.equal(readWarmSecs('abc'), 30);
});

test('NVR_APP_FAST_PROBE=1 gives ffmpeg a smaller first look at ISUP and CP Plus video', () => {
  assert.equal(readFastProbe('1'), true);
  assert.equal(readFastProbe(undefined), false);
  const normal = buildGo2rtcConfig('127.0.0.1:1984', { username: 'u', password: 'p' });
  const fast = buildGo2rtcConfig('127.0.0.1:1984', { username: 'u', password: 'p' }, { fastProbe: true });
  assert.match(normal, /isup: "-fflags nobuffer -flags low_delay -f mpeg -probesize 262144 -analyzeduration 1000000 -i \{input\}"/);
  assert.match(fast, /isup: "-fflags nobuffer -flags low_delay -f mpeg -probesize 65536 -analyzeduration 300000 -i \{input\}"/);
  assert.match(fast, /cpplus: "-fflags nobuffer -flags low_delay -f dhav -probesize 65536 -analyzeduration 200000 -i \{input\}"/);
  // analyzeduration 0 would mean ffmpeg's own default (5 s), the opposite of what is wanted.
  assert.doesNotMatch(fast, /analyzeduration 0\b/);
});

test('unwatched sub streams are held for Hikvision and RTSP recorders, not for CP Plus private video', async () => {
  const { createNvrService } = await import('../src/nvr-service.js');
  const quietCpplus = { ready: true, servesRecorder: (nvr) => nvr.vendor === 'cpplus' };
  const service = createNvrService({ cpplusVideo: quietCpplus });
  assert.equal(service.keepsWarm({ id: 'a', vendor: 'hikvision', host: '10.0.0.2' }), true);
  assert.equal(service.keepsWarm({ id: 'b', vendor: 'dahua', host: '10.0.0.3' }), true);
  assert.equal(service.keepsWarm({ id: 'c', vendor: 'cpplus', host: '10.0.0.4' }), false);
});

test('timeline pictures: snapshots for Hikvision and RTSP, live frames only for CP Plus private video, none for a CP Plus elsewhere without video', async () => {
  const { createNvrService } = await import('../src/nvr-service.js');
  const service = createNvrService({ cpplusVideo: { ready: true, servesRecorder: (nvr) => nvr.vendor === 'cpplus' && Boolean(nvr.host) } });
  assert.equal(service.previewMode({ id: 'a', vendor: 'hikvision', host: '10.0.0.2' }), 'snapshot');
  assert.equal(service.previewMode({ id: 'b', vendor: 'dahua', host: '10.0.0.3' }), 'snapshot');
  assert.equal(service.previewMode({ id: 'c', vendor: 'cpplus', host: '10.0.0.4' }), 'live');
  assert.equal(service.previewMode({ id: 'd', vendor: 'cpplus', registrationId: 'R1' }), 'none');
});
