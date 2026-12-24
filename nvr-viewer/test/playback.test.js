import { test, before, after } from 'node:test';
import http from 'node:http';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createPlaybackStreams, parsePlaybackName, playbackStreamName, PLAYBACK_NAME_RE,
} from '../src/recordings/playback-streams.js';
import { parseCameraList, validatePlaybackRequest, validateSearchQuery } from '../src/recordings/validate.js';
import { STREAM_NAME_RE } from '../src/web/media-proxy.js';
import { createStreamEnsurer } from '../src/web/routes.js';
import { createIsupGateway } from '../src/isup/gateway.js';
import { buildGo2rtcConfig, createMediaServer } from '../src/media/go2rtc.js';
import { createApp } from '../src/app.js';
import { createStore } from '../src/store.js';
import { CONFIG } from '../src/config.js';
import { parseClock } from '../src/recordings/clock.js';
import { IsapiError } from '../src/isapi/client.js';

const START = parseClock('2026-12-21T10:15:00');

/** A fake go2rtc: which streams exist and how many players watch each. */
const fakeMedia = () => {
  const streams = new Map();
  return {
    streams,
    status: () => ({ running: true, reason: '', url: '/media' }),
    target: () => null,
    registerStream: async (name, sources) => { streams.set(name, { sources, consumers: 0 }); return true; },
    removeStream: async (name) => streams.delete(name),
    hasStream: async (name) => streams.has(name),
    streamConsumers: async (name) => streams.get(name)?.consumers ?? 0,
  };
};

test('play-session names carry recorder, camera and start, and only those pass the player proxy', () => {
  const name = playbackStreamName('0a1b2c3d', 5, START, 'abc123');
  assert.equal(name, `nvr_0a1b2c3d_pb_5_${START}_abc123`);
  assert.deepEqual(parsePlaybackName(name), { nvrId: '0a1b2c3d', cameraNo: 5, start: START });
  assert.match(playbackStreamName('0a1b2c3d', 5, START), PLAYBACK_NAME_RE, 'random tag is 6 hex characters');
  assert.ok(STREAM_NAME_RE.test(name));
  assert.ok(STREAM_NAME_RE.test('nvr_0a1b2c3d_102'), 'live names still pass');
  for (const bad of ['nvr_0a1b2c3d_pb_5_1797', `nvr_0a1b2c3d_pb_5_${START}`, `nvr_0a1b2c3d_pb_5_${START}_abc123&src=rtsp://x`,
    `nvr_0A1B2C3D_pb_5_${START}_abc123`, `nvr_0a1b2c3d_pb_5000_${START}_abc123`, 'rtsp://evil/']) {
    assert.equal(STREAM_NAME_RE.test(bad), false, bad);
    assert.equal(parsePlaybackName(bad), null, bad);
  }
});

test('search and playback requests are checked before anything reaches a recorder', () => {
  const q = (s) => validateSearchQuery(new URLSearchParams(s));
  assert.deepEqual(q('camera=5&from=2026-12-21T00:00:00&to=2026-12-21T23:59:59').value.cameraNos, [5]);
  assert.deepEqual(parseCameraList('3,1,3').value, [3, 1]);
  assert.match(q('from=2026-12-21T00:00:00&to=2026-12-21T23:59:59').error, /camera/i);
  assert.match(q('camera=0&from=2026-12-21T00:00:00&to=2026-12-21T23:59:59').error, /1 to 256/);
  assert.match(q('camera=1;2&from=2026-12-21T00:00:00&to=2026-12-21T23:59:59').error, /camera number/);
  assert.match(q(`camera=${Array.from({ length: 65 }, (_, i) => i + 1).join(',')}&from=2026-12-21T00:00:00&to=2026-12-21T23:59:59`).error, /at most 64/);
  assert.match(q('camera=1&from=2026-12-21&to=2026-12-21T23:59:59').error, /times like/);
  assert.match(q('camera=1&from=2026-12-21T10:00:00&to=2026-12-21T09:00:00').error, /after/);
  assert.match(q('camera=1&from=2026-12-20T00:00:00&to=2026-12-21T23:59:59').error, /one day/);

  const p = validatePlaybackRequest({ camera: 5, start: '2026-12-21T10:15:00' }).value;
  assert.deepEqual(p, { cameraNo: 5, start: START, end: START + 3 * 3600, quality: 'main' });
  assert.match(validatePlaybackRequest({ camera: 'x', start: '2026-12-21T10:15:00' }).error, /camera/);
  assert.match(validatePlaybackRequest({ camera: true, start: '2026-12-21T10:15:00' }).error, /camera/);
  assert.match(validatePlaybackRequest({ camera: 5, start: '20261221T101500' }).error, /start/);
  assert.match(validatePlaybackRequest(null).error, /camera/);
});

test('play sessions are closed on request, and the oldest go past the limit', async () => {
  const media = fakeMedia();
  const pb = createPlaybackStreams({ media, maxStreams: 2 });
  const names = ['aaaaa1', 'aaaaa2', 'aaaaa3'].map((tag) => playbackStreamName('0a1b2c3d', 1, START, tag));
  for (const name of names) assert.equal(await pb.open(name, ['src']), true);
  assert.deepEqual([...media.streams.keys()], names.slice(1));
  assert.equal(await pb.close(names[2]), true);
  assert.equal(await pb.close(names[2]), false, 'closing twice is harmless');
  assert.equal(await pb.open('not-a-playback-name', ['src']), false);
  assert.equal(pb.size(), 1);
  await pb.closeRecorder('0a1b2c3d');
  assert.equal(pb.size(), 0);
  assert.equal(media.streams.size, 0);
});

test('unwatched play sessions are swept after a grace period; watched and unknown-state ones stay', async () => {
  let clock = 0;
  const media = fakeMedia();
  const pb = createPlaybackStreams({ media, now: () => clock });
  const watched = playbackStreamName('0a1b2c3d', 1, START, 'bbbbb1');
  const idle = playbackStreamName('0a1b2c3d', 2, START, 'bbbbb2');
  const unsure = playbackStreamName('0a1b2c3d', 3, START, 'bbbbb3');
  await pb.open(watched, ['a']); await pb.open(idle, ['b']); await pb.open(unsure, ['c']);
  media.streams.get(watched).consumers = 1;
  const asked = media.streamConsumers;
  media.streamConsumers = async (name) => (name === unsure ? null : asked(name));
  await pb.sweep();
  assert.equal(pb.size(), 3, 'nothing is removed during the grace period');
  clock = 60_000; await pb.sweep();
  assert.equal(pb.has(idle), true, 'one idle look is not enough');
  clock = 90_000; await pb.sweep();
  assert.equal(pb.has(idle), false);
  assert.equal(pb.has(watched), true);
  assert.equal(pb.has(unsure), true);
  clock = 9 * 3600_000; await pb.sweep();
  assert.equal(pb.size(), 0, 'nothing lives longer than the maximum age');
});

test('the player proxy re-registers only open play sessions of existing recorders', async () => {
  const media = fakeMedia();
  const pb = createPlaybackStreams({ media });
  const name = playbackStreamName('0a1b2c3d', 1, START, 'ccccc1');
  await pb.open(name, ['src-a']);
  media.streams.clear(); // go2rtc restarted
  const store = { get: (id) => (id === '0a1b2c3d' ? { id } : null) };
  const ensure = createStreamEnsurer({ store, service: {}, media, playback: pb });
  assert.equal(await ensure(name), true);
  assert.deepEqual(media.streams.get(name).sources, ['src-a']);
  assert.equal(await ensure(playbackStreamName('0a1b2c3d', 1, START, 'ccccc2')), false, 'never opened');
  assert.equal(await ensure(playbackStreamName('11111111', 1, START, 'ccccc1')), false, 'unknown recorder');
  assert.equal(await createStreamEnsurer({ store, service: {}, media })(name), false, 'no registry, no playback');
  const live = (isStarting) => createStreamEnsurer({ store: { get: async () => ({ id: 'aaaa1111' }) }, service: { isStarting: () => isStarting }, media: { hasStream: async () => true } })('nvr_aaaa1111_102');
  assert.deepEqual([await live(true), await live(false)], [false, true], 'no video from a recorder that is just starting');
});

test('the gateway playback URL carries device, channel, times and token; playback ability comes from /health', async () => {
  let healthCalls = 0;
  const request = async ({ url }) => {
    if (new URL(url).pathname === '/health') { healthCalls += 1; return { status: 200, body: Buffer.from('{"ok":true,"playback":true}') }; }
    return { status: 404, body: Buffer.from('') };
  };
  const gw = createIsupGateway({ url: 'http://isup-gateway:8081/', token: 'tok_0123456789abcdef', request });
  assert.equal(gw.playbackSource('J13218363', 5, '20261221T101500', '20261221T131500'),
    'ffmpeg:http://isup-gateway:8081/playback/J13218363/5?start=20261221T101500&end=20261221T131500&token=tok_0123456789abcdef#input=isuppb#video=copy');
  assert.equal(await gw.playbackReady(), true);
  assert.equal(await gw.playbackReady(), true);
  assert.equal(healthCalls, 1, 'cached');
  const old = createIsupGateway({ url: 'http://g', token: 'tok_0123456789abcdef', request: async () => ({ status: 200, body: Buffer.from('{"ok":true}') }) });
  assert.equal(await old.playbackReady(), false, 'a gateway without playback');
  const down = createIsupGateway({ url: 'http://g', token: 'tok_0123456789abcdef', request: async () => { throw new Error('refused'); } });
  assert.equal(await down.playbackReady(), false);
  assert.equal(await createIsupGateway({}).playbackReady(), false);
});

test('go2rtc gets a paced input for playback, and can forget a stream and count its players', async () => {
  const yaml = buildGo2rtcConfig('127.0.0.1:1984', { username: 'u', password: 'p' });
  assert.match(yaml, /\n {2}isuppb: "-re -f mpeg .*-i \{input\}"/);
  const calls = [];
  const request = async ({ method = 'GET', url }) => {
    calls.push(`${method} ${new URL(url).search}`);
    if (url.endsWith('/api')) return { status: 200 };
    if (method === 'DELETE') return { status: 200, body: Buffer.from('') };
    if (url.includes('watched')) return { status: 200, body: Buffer.from('{"producers":[{}],"consumers":[{},{}]}') };
    if (url.includes('gone')) return { status: 404, body: Buffer.from('') };
    return { status: 200, body: Buffer.from('{"producers":[{}],"consumers":null}') };
  };
  const media = createMediaServer({ binPath: 'x', apiUrl: 'http://127.0.0.1:1984', configPath: 'x', request, logger: { info() {}, warn() {}, error() {} } });
  await media.start();
  assert.equal(await media.streamConsumers('watched'), 2);
  assert.equal(await media.streamConsumers('idle'), 0);
  assert.equal(await media.streamConsumers('gone'), 0);
  assert.equal(await media.removeStream('idle'), true);
  assert.ok(calls.includes('DELETE ?src=idle'));
});

describeRoutes();

function describeRoutes() {
  let app; let base; let nvrId; let media; let service;
  const silent = { info() {}, warn() {}, error() {} };

  before(async () => {
    media = fakeMedia();
    service = {
      support: { search: true, playback: true },
      recordingSupport: async () => service.support,
      searchRecordings: async (nvr, q) => {
        service.lastQuery = q;
        return q.cameraNos.map((cameraNo) => ({ cameraNo, truncated: false, segments: [{ start: q.from + 60, end: q.from + 3600, type: 'motion' }] }));
      },
      playbackSource: async (nvr, span) => {
        service.lastSpan = span;
        return service.support.playback ? `ffmpeg:http://gw/playback/J1/${span.cameraNo}?start=x#input=isuppb#video=copy` : null;
      },
      subKept: false,
      playbackSubAvailable: async () => service.subKept,
      forget() {},
      ended: [],
      endPlayback: (name) => service.ended.push(name),
      // Like the CP Plus sessions: null once the session is closed (or when the player steers it).
      controlPlayback: (nvr, name, change) => (service.support.controls && !service.ended.includes(name) ? { rate: change.rate ?? 1, paused: Boolean(change.paused) } : null),
      stops: new Map(),
      playbackStatus: (nvr, name) => service.stops.get(name) ?? null,
    };
    const store = await createStore(path.join(await mkdtemp(path.join(tmpdir(), 'nvr-rec-')), 'nvrs.json'));
    nvrId = (await store.add({ name: 'Office', vendor: 'hikvision', host: '', registrationId: 'J1', httpPort: 80, rtspPort: 554, useHttps: false, username: '', password: '' })).id;
    app = createApp({ store, service, media, publicDir: CONFIG.publicDir, logger: silent });
    await new Promise((r) => app.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${app.address().port}`;
  });
  after(async () => { await new Promise((r) => app.close(r)); });

  const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const DAY = 'from=2026-12-21T00:00:00&to=2026-12-21T23:59:59';

  test('GET recordings lists each camera\'s spans on the recorder clock', async () => {
    const { status, body } = await call('GET', `/api/nvrs/${nvrId}/recordings?camera=5,6&${DAY}`);
    assert.equal(status, 200);
    assert.deepEqual(service.lastQuery.cameraNos, [5, 6]);
    assert.deepEqual(body.data.cameras[0], { cameraNo: 5, truncated: false, segments: [{ start: '2026-12-21T00:01:00', end: '2026-12-21T01:00:00', type: 'motion' }] });
    assert.equal(body.data.playback, true);
  });

  test('GET recordings refuses bad input, unknown recorders and recorders without recordings', async () => {
    assert.equal((await call('GET', `/api/nvrs/${nvrId}/recordings?camera=x&${DAY}`)).status, 400);
    assert.equal((await call('GET', `/api/nvrs/${nvrId}/recordings?camera=1&from=2026-12-21T00:00:00`)).status, 400);
    assert.equal((await call('GET', `/api/nvrs/ffffffff/recordings?camera=1&${DAY}`)).status, 404);
    service.support = { search: false, playback: false };
    const none = await call('GET', `/api/nvrs/${nvrId}/recordings?camera=1&${DAY}`);
    assert.equal(none.status, 409);
    assert.equal(none.body.error, "Recordings for this recorder aren't available yet.");
    const support = await call('GET', `/api/nvrs/${nvrId}/recordings/support`);
    assert.deepEqual(support.body.data, { search: false, playback: false, buffered: false, message: "Recordings for this recorder aren't available yet." });
    service.support = { search: true, playback: true };
  });

  test('recorder errors during a search come back as the usual error codes', async () => {
    const real = service.searchRecordings;
    service.searchRecordings = async () => { throw new IsapiError('UNREACHABLE'); };
    const r = await call('GET', `/api/nvrs/${nvrId}/recordings?camera=1&${DAY}`);
    service.searchRecordings = real;
    assert.equal(r.status, 504);
    assert.equal(r.body.code, 'UNREACHABLE');
  });

  test('POST playback registers a session stream with an H.264 fallback, DELETE ends it', async () => {
    const { status, body } = await call('POST', `/api/nvrs/${nvrId}/playback`, { camera: 5, start: '2026-12-21T10:15:00' });
    assert.equal(status, 201);
    const name = body.data.stream;
    assert.match(name, new RegExp(`^nvr_${nvrId}_pb_5_${START}_[a-f0-9]{6}$`));
    assert.equal(body.data.end, '2026-12-21T13:15:00');
    assert.deepEqual(media.streams.get(name).sources, ['ffmpeg:http://gw/playback/J1/5?start=x#input=isuppb#video=copy', `ffmpeg:${name}#video=h264`]);
    const other = await call('DELETE', `/api/nvrs/ffffffff/playback/${name}`);
    assert.equal(other.status, 404, 'a session can only be ended through its own recorder');
    const stop = await call('DELETE', `/api/nvrs/${nvrId}/playback/${name}`);
    assert.deepEqual(stop.body.data, { stream: name, stopped: true });
    assert.equal(media.streams.has(name), false);
  });

  test('POST playback plays the sub stream only where the recorder kept it, and says which', async () => {
    const asked = { camera: 5, start: '2026-12-21T10:15:00', quality: 'sub' };
    const main = await call('POST', `/api/nvrs/${nvrId}/playback`, asked);
    assert.equal(main.body.data.quality, 'main');
    assert.equal(service.lastSpan.quality, 'main');
    service.subKept = true;
    const sub = await call('POST', `/api/nvrs/${nvrId}/playback`, asked);
    service.subKept = false;
    assert.equal(sub.body.data.quality, 'sub');
    assert.equal(service.lastSpan.quality, 'sub');
    assert.equal((await call('POST', `/api/nvrs/${nvrId}/playback`, { ...asked, quality: 'best' })).status, 400);
    await call('DELETE', `/api/nvrs/${nvrId}/playback/${main.body.data.stream}`);
    await call('DELETE', `/api/nvrs/${nvrId}/playback/${sub.body.data.stream}`);
  });

  test('POST playback refuses bad input and recorders that cannot play back yet', async () => {
    assert.equal((await call('POST', `/api/nvrs/${nvrId}/playback`, { camera: 5, start: 'now' })).status, 400);
    assert.equal((await call('POST', `/api/nvrs/${nvrId}/playback`, { camera: 0, start: '2026-12-21T10:15:00' })).status, 400);
    service.support = { search: true, playback: false };
    const r = await call('POST', `/api/nvrs/${nvrId}/playback`, { camera: 5, start: '2026-12-21T10:15:00' });
    service.support = { search: true, playback: true };
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'NOT_SUPPORTED');
  });

  test('a play session the recorder steers takes speed and pause; others are refused', async () => {
    service.support = { search: true, playback: true, controls: true };
    const { body } = await call('POST', `/api/nvrs/${nvrId}/playback`, { camera: 5, start: '2026-12-21T10:15:00' });
    const name = body.data.stream;
    assert.equal(body.data.controls, true);
    const url = `/api/nvrs/${nvrId}/playback/${name}/control`;
    assert.deepEqual((await call('POST', url, { speed: 4 })).body.data, { stream: name, rate: 4, paused: false });
    assert.deepEqual((await call('POST', url, { paused: true })).body.data, { stream: name, rate: 1, paused: true });
    for (const bad of [{ speed: 3 }, { speed: true }, { paused: 'yes' }, {}]) {
      assert.equal((await call('POST', url, bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await call('POST', `/api/nvrs/ffffffff/playback/${name}/control`, { speed: 2 })).status, 404);
    assert.equal((await call('POST', `/api/nvrs/${nvrId}/playback/nvr_${nvrId}_102/control`, { speed: 2 })).status, 404);
    service.support = { search: true, playback: true };
    const refused = await call('POST', url, { speed: 2 });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'NOT_SUPPORTED');
    await call('DELETE', `/api/nvrs/${nvrId}/playback/${name}`);
    assert.ok(service.ended.includes(name), 'ending a session also ends it at the recorder');
    service.support = { search: true, playback: true, controls: true };
    const closed = await call('POST', url, { speed: 2 });
    assert.deepEqual([closed.status, closed.body.code], [404, 'NOT_FOUND'], 'a closed session says it has ended');
    assert.match(closed.body.error, /has ended/);
  });

  test('GET a play session says where the recorder stopped it, and whether that was early', async () => {
    const name = `nvr_${nvrId}_pb_1_${START}_c0ffee`;
    const url = `/api/nvrs/${nvrId}/playback/${name}`;
    assert.equal((await call('GET', url)).status, 404, 'no such session');
    service.stops.set(name, { running: true, ended: false, rate: 8, stop: null });
    assert.deepEqual((await call('GET', url)).body.data, {
      stream: name, running: true, ended: false, rate: 8, stoppedEarly: false, stoppedAt: null, stoppedRate: null,
    });
    service.stops.set(name, { running: false, ended: true, rate: 8, stop: { early: true, at: START + 30, rate: 8 } });
    const stopped = (await call('GET', url)).body.data;
    assert.deepEqual([stopped.stoppedEarly, stopped.stoppedAt, stopped.stoppedRate], [true, '2026-12-21T10:15:30', 8]);
    assert.equal((await call('GET', `/api/nvrs/ffffffff/playback/${name}`)).status, 404, 'only through its own recorder');
    assert.equal((await call('GET', `/api/nvrs/${nvrId}/playback/nvr_${nvrId}_102`)).status, 404, 'not a play session');
    service.stops.clear();
  });

  test('the player proxy refuses a play session that is not open', async () => {
    const status = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: app.address().port, path: `/media/api/ws?src=nvr_${nvrId}_pb_5_${START}_deadbe`,
        headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' },
      });
      req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
      req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 404);
  });

  test('removing a recorder ends its play sessions', async () => {
    const { body } = await call('POST', `/api/nvrs/${nvrId}/playback`, { camera: 2, start: '2026-12-21T10:15:00' });
    assert.equal(media.streams.has(body.data.stream), true);
    await call('DELETE', `/api/nvrs/${nvrId}`);
    assert.equal(media.streams.has(body.data.stream), false);
  });
}
