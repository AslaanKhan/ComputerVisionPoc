// The saved-video routes end to end through the app: record a clip from a live tile, export a
// Hikvision recording through a fake ISUP gateway, download, seek, delete. ffmpeg is faked.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { createNvrService } from '../src/nvr-service.js';
import { createIsupGateway } from '../src/isup/gateway.js';
import { createMp4Jobs } from '../src/clips/mp4-jobs.js';
import { CONFIG } from '../src/config.js';
import { createExportNotes } from '../src/clips/export-notes.js';
import { parseClock } from '../src/recordings/clock.js';
import { fakeFfmpeg, manualTimers } from './helpers/fake-ffmpeg.js';

const HIK = Object.freeze({ id: '1a2b3c4d', name: 'Shop', updatedAt: 't1', host: '', vendor: 'hikvision', registrationId: 'J13218363' });
const HIK_DIRECT = Object.freeze({ id: '2b3c4d5e', name: 'Depot', updatedAt: 't1', vendor: 'hikvision', host: '192.0.2.20', rtspPort: 554, username: 'admin', password: 's3cret' });
const CPPLUS = Object.freeze({ id: 'c0ffee01', name: 'Office', updatedAt: 't1', vendor: 'cpplus', host: '192.0.2.10', rtspPort: 554, username: 'u', password: 'p' });
const GATEWAY = 'http://gateway.test:8080';
const silent = { info() {}, warn() {}, error() {} };
const servers = [];
after(() => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))));

async function startApp({
  ffmpeg = fakeFfmpeg(), live = true, withClips = true, ensureDelayMs = 0, maxActive = 4, cpplusDownload = false, exportNotes = null,
} = {}) {
  const store = { get: (id) => [HIK, HIK_DIRECT, CPPLUS].find((n) => n.id === id) ?? null, list: () => [HIK, HIK_DIRECT, CPPLUS] };
  const gatewayAsked = [];
  const isup = createIsupGateway({
    url: GATEWAY, token: 'gw-token',
    request: async ({ url }) => { gatewayAsked.push(url); return { status: 200, body: Buffer.from(JSON.stringify({ playback: true })) }; },
  });
  const noSession = async () => { throw new Error('no CP Plus session may be opened here'); };
  const cpplus = { acquire: noSession, openOnce: noSession, registeredSession: () => null, release() {}, dropSession: () => 'x' };
  const real = createNvrService({ isup, cpplus });
  // CP Plus downloads come from the private-protocol module (tested on its own): its source here.
  const ended = [];
  const service = !cpplusDownload ? real : ({
    ...real,
    playbackSource: async (nvr, opts) => (nvr.id === CPPLUS.id && opts.kind === 'download'
      ? `ffmpeg:http://127.0.0.1:41234/cpplus-playback/${nvr.id}/${opts.name}?token=Ab_c-9#input=cpplus#video=copy`
      : real.playbackSource(nvr, opts)),
    endPlayback: (name) => { ended.push(name); return true; },
    // The first picture the save sent: the keyframe 3 s before 11:40:00, while its session is open.
    savedFrom: (nvr, name) => (ended.includes(name) ? null : parseClock('2026-12-21T11:39:57')),
  });
  const registered = new Map();
  const removed = [];
  const media = {
    status: () => ({ running: true, reason: '', url: '/media' }),
    target: () => null,
    hasStream: async () => { await new Promise((r) => setTimeout(r, ensureDelayMs)); return live; },
    registerStream: async (name, sources) => { registered.set(name, sources); return live; },
    removeStream: async (name) => { removed.push(name); return true; },
  };
  const timers = manualTimers();
  const clips = withClips ? createMp4Jobs({
    dir: await mkdtemp(path.join(tmpdir(), 'nvr-clip-routes-')), ffmpegBin: 'ffmpeg', spawnFn: ffmpeg.spawnFn,
    logger: silent, setTimer: timers.setTimer, clearTimer: timers.clearTimer, maxActive,
    statfsFn: async () => ({ bavail: 1e9, bsize: 4096 }),
  }) : null;
  const server = createApp({ store, service, media, publicDir: CONFIG.publicDir, logger: silent, clips, clipMaxSecs: 120, exportNotes });
  servers.push(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(base + url, {
      method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  return { call, ffmpeg, gatewayAsked, registered, removed, base, ended };
}

test('record a live clip: start, start again, stop, download, seek, delete', async () => {
  const { call, ffmpeg } = await startApp();
  const listed = await call('GET', '/api/clips');
  assert.equal(listed.body.data.available, true);
  assert.equal(listed.body.data.maxClipSecs, 120);

  const started = await call('POST', `/api/nvrs/${HIK.id}/clips`, { streamId: '102' });
  assert.equal(started.status, 201);
  const clip = started.body.data;
  assert.equal(clip.state, 'recording');
  assert.equal(clip.maxSecs, 120);
  assert.ok(ffmpeg.runs[0].args.includes(`rtsp://127.0.0.1:8554/nvr_${HIK.id}_102`));
  assert.equal(ffmpeg.runs[0].args[ffmpeg.runs[0].args.indexOf('-t') + 1], '120', 'bounded length');

  const again = await call('POST', `/api/nvrs/${HIK.id}/clips`, { streamId: '102' });
  assert.equal(again.status, 200);
  assert.equal(again.body.data.id, clip.id, 'one recording per stream');
  assert.equal(ffmpeg.runs.length, 1);

  assert.equal((await call('GET', `/api/clips/${clip.id}/file`)).status, 404, 'not ready while recording');
  const stopped = await call('POST', `/api/clips/${clip.id}/stop`, {});
  assert.equal(stopped.body.data.state, 'done');

  const file = await call('GET', `/api/clips/${clip.id}/file`);
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-type'), 'video/mp4');
  assert.equal(file.body.length, 2048);
  assert.equal(file.headers.get('content-disposition'), null, 'shown in the page, not saved');

  const part = await call('GET', `/api/clips/${clip.id}/file`, undefined, { Range: 'bytes=100-199' });
  assert.equal(part.status, 206);
  assert.equal(part.body.length, 100);
  assert.equal(part.headers.get('content-range'), 'bytes 100-199/2048');

  const download = await call('GET', `/api/clips/${clip.id}/file?download=1`);
  assert.match(download.headers.get('content-disposition'), /^attachment; filename="clip-stream102-\d{8}T\d{6}\.mp4"$/);

  assert.equal((await call('DELETE', `/api/clips/${clip.id}`)).status, 200);
  assert.equal((await call('GET', `/api/clips/${clip.id}`)).status, 404);
});

test('a camera without live video is not recorded', async () => {
  const { call, ffmpeg } = await startApp({ live: false });
  const res = await call('POST', `/api/nvrs/${HIK.id}/clips`, { streamId: '101' });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'NOT_LIVE');
  assert.equal(ffmpeg.runs.length, 0);
});

test('bad requests: unknown recorder, bad stream id, names that try to leave the folder', async () => {
  const { call, ffmpeg } = await startApp();
  assert.equal((await call('POST', '/api/nvrs/ffffffff/clips', { streamId: '101' })).status, 404);
  assert.equal((await call('POST', `/api/nvrs/${HIK.id}/clips`, { streamId: '../x' })).status, 400);
  assert.equal((await call('POST', `/api/nvrs/${HIK.id}/clips`, {})).status, 400);
  assert.equal((await call('GET', '/api/clips/..%2F..%2Fnvrs.json/file')).status, 404);
  assert.equal((await call('GET', `/api/clips/live_${HIK.id}_101_20261221T101500_abcdef/file`)).status, 404);
  assert.equal((await call('DELETE', `/api/clips/live_${HIK.id}_101_20261221T101500_abcdef`)).status, 404);
  assert.equal(ffmpeg.runs.length, 0);
});

test('without ffmpeg the feature says it is unavailable', async () => {
  const { call } = await startApp({ ffmpeg: fakeFfmpeg({ present: false }) });
  const listed = await call('GET', '/api/clips');
  assert.equal(listed.body.data.available, false);
  assert.match(listed.body.data.reason, /ffmpeg/);
  const res = await call('POST', `/api/nvrs/${HIK.id}/clips`, { streamId: '101' });
  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'UNAVAILABLE');
});

test('an app without a clip store answers "not set up"', async () => {
  const { call } = await startApp({ withClips: false });
  assert.equal((await call('GET', '/api/clips')).body.data.available, false);
  assert.equal((await call('POST', `/api/nvrs/${HIK.id}/clips`, { streamId: '101' })).status, 503);
});

test('export a Hikvision recording: the gateway playback goes to go2rtc, ffmpeg reads it from the loopback', async () => {
  const { call, ffmpeg, gatewayAsked, registered, removed } = await startApp();
  const res = await call('POST', `/api/nvrs/${HIK.id}/exports`, { camera: 3, start: '2026-12-21T10:00:00', end: '2026-12-21T10:05:00' });
  assert.equal(res.status, 201);
  const clip = res.body.data;
  assert.equal(clip.kind, 'rec');
  assert.deepEqual(clip.meta, { cameraNo: 3, start: '2026-12-21T10:00:00', end: '2026-12-21T10:05:00' });
  assert.ok(gatewayAsked.every((u) => u === `${GATEWAY}/health`), 'only the gateway\'s health is asked by the app');
  const [[name, sources]] = [...registered];
  assert.match(name, new RegExp(`^nvr_${HIK.id}_pb_3_\\d+_[a-f0-9]{6}$`));
  const source = new URL(sources[0].slice('ffmpeg:'.length).split('#')[0]);
  assert.equal(`${source.origin}${source.pathname}`, `${GATEWAY}/playback/J13218363/3`);
  assert.equal(source.searchParams.get('start'), '20261221T100000');
  assert.equal(source.searchParams.get('end'), '20261221T100500');
  const { args } = ffmpeg.runs[0];
  assert.equal(args[args.indexOf('-i') + 1], `rtsp://127.0.0.1:8554/${name}`);
  assert.ok(!args.some((a) => /token=|gw-token|@/.test(a)), 'no token or login on ffmpeg\'s command line');
  assert.equal(args[args.indexOf('-t') + 1], '300');
  assert.equal(args[args.indexOf('-progress') + 1], 'pipe:1', 'the export is watched for the end of the recording');

  const done = await call('POST', `/api/clips/${clip.id}/stop`, {});
  assert.equal(done.body.data.state, 'done');
  assert.deepEqual(removed, [name], 'the play stream is removed once the video is saved');
  const download = await call('GET', `/api/clips/${clip.id}/file?download=1`);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-disposition'), 'attachment; filename="recording-camera3-20261221T100000.mp4"');
  const all = await call('GET', '/api/clips');
  assert.ok(all.body.data.clips.some((c) => c.id === clip.id));
});

test('a Hikvision recorder\'s own RTSP playback is exported without its login on ffmpeg\'s command line', async () => {
  const { call, ffmpeg, registered, removed } = await startApp();
  const res = await call('POST', `/api/nvrs/${HIK_DIRECT.id}/exports`, { camera: 1, start: '2026-12-21T10:00:00', end: '2026-12-21T10:01:00' });
  assert.equal(res.status, 201);
  const [[name, sources]] = [...registered];
  assert.match(sources[0], /^rtsp:\/\/admin:s3cret@192\.0\.2\.20:554\//, 'go2rtc gets the login');
  const { args } = ffmpeg.runs[0];
  assert.equal(args[args.indexOf('-i') + 1], `rtsp://127.0.0.1:8554/${name}`);
  assert.ok(!args.some((a) => /s3cret|admin|@/.test(a)));
  await call('POST', `/api/clips/${res.body.data.id}/stop`, {});
  assert.deepEqual(removed, [name]);
});

test('an export that cannot start removes its play stream again', async () => {
  const { call, registered, removed } = await startApp({ ffmpeg: fakeFfmpeg(), maxActive: 0 });
  const res = await call('POST', `/api/nvrs/${HIK.id}/exports`, { camera: 3, start: '2026-12-21T10:00:00', end: '2026-12-21T10:05:00' });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'BUSY');
  assert.deepEqual(removed, [...registered.keys()]);
});

test('presses on the same tile at once start one recording', async () => {
  const { call, ffmpeg } = await startApp({ ensureDelayMs: 20 });
  const answers = await Promise.all(Array.from({ length: 6 }, () => call('POST', `/api/nvrs/${HIK.id}/clips`, { streamId: '101' })));
  assert.equal(ffmpeg.runs.length, 1);
  assert.equal(new Set(answers.map((a) => a.body.data.id)).size, 1);
  assert.deepEqual(answers.map((a) => a.status).sort(), [200, 200, 200, 200, 200, 201]);
});

test('HEAD works where GET does: a saved video\'s size without its bytes', async () => {
  const { call, base } = await startApp();
  const clip = (await call('POST', `/api/nvrs/${HIK.id}/clips`, { streamId: '102' })).body.data;
  await call('POST', `/api/clips/${clip.id}/stop`, {});
  const head = await fetch(`${base}/api/clips/${clip.id}/file`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '2048');
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal((await fetch(`${base}/api/status`, { method: 'HEAD' })).status, 200);
});

test('a CP Plus save is read by ffmpeg straight from the loopback, a little longer for its keyframe start', async () => {
  const notes = createExportNotes({ dir: await mkdtemp(path.join(tmpdir(), 'nvr-clip-notes-')) });
  const { call, ffmpeg, registered, ended } = await startApp({ cpplusDownload: true, exportNotes: notes });
  const res = await call('POST', `/api/nvrs/${CPPLUS.id}/exports`, { camera: 2, start: '2026-12-21T11:40:00', end: '2026-12-21T11:41:00' });
  assert.equal(res.status, 201);
  assert.equal(registered.size, 0, 'no go2rtc stream: go2rtc dropped the first seconds');
  const { args } = ffmpeg.runs[0];
  const input = args[args.indexOf('-i') + 1];
  assert.match(input, new RegExp(`^http://127\\.0\\.0\\.1:41234/cpplus-playback/${CPPLUS.id}/nvr_${CPPLUS.id}_pb_2_\\d+_[a-f0-9]{6}\\?token=Ab_c-9$`));
  assert.equal(args[args.indexOf('-i') - 1], '1000000');
  assert.ok(args.includes('dhav'));
  assert.ok(!args.some((a) => /\bp@|:p@|u:p/.test(a)), 'no recorder login');
  assert.equal(args[args.indexOf('-t') + 1], '64', '60 s asked, plus up to 4 s before it to its keyframe');
  await call('POST', `/api/clips/${res.body.data.id}/stop`, {});
  assert.equal(ended.length, 1, 'the recorder session is ended once the video is saved');
  const note = await notes.read(res.body.data.id);
  assert.deepEqual([note?.start, note?.startedAt], ['2026-12-21T11:40:00', '2026-12-21T11:39:57'], 'the first picture is noted before the session ends');
});

test('exports: CP Plus is not offered (no session opened), bad ranges are refused', async () => {
  const { call, ffmpeg } = await startApp();
  const cp = await call('POST', `/api/nvrs/${CPPLUS.id}/exports`, { camera: 1, start: '2026-12-21T10:00:00', end: '2026-12-21T10:01:00' });
  assert.equal(cp.status, 409);
  assert.equal(cp.body.code, 'NOT_SUPPORTED');
  const long = await call('POST', `/api/nvrs/${HIK.id}/exports`, { camera: 1, start: '2026-12-21T10:00:00', end: '2026-12-21T11:00:00' });
  assert.equal(long.status, 400);
  assert.equal(ffmpeg.runs.length, 0);
});

test('a video deleted while its download starts still downloads under its own name', async () => {
  const { writeFile } = await import('node:fs/promises');
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-clip-race-'));
  const id = `rec_${HIK.id}_3_20261221T100000_abcdef`;
  const file = path.join(dir, `${id}.mp4`);
  await writeFile(file, Buffer.alloc(16, 1));
  const clips = {
    file: async () => ({ path: file, size: 16 }),
    status: async () => null, // gone by the time anyone asks
    stopAll: async () => undefined,
  };
  const store = { get: () => null, list: () => [] };
  const media = { status: () => ({ running: false, reason: '', url: '' }), target: () => null };
  const server = createApp({ store, service: {}, media, publicDir: CONFIG.publicDir, logger: silent, clips });
  servers.push(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/clips/${id}/file?download=1`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-disposition'), 'attachment; filename="recording-camera3-20261221T100000.mp4"');
  assert.equal((await res.arrayBuffer()).byteLength, 16);
});
