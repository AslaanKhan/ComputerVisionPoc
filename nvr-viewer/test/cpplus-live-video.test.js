import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { channelOf, createCpplusVideo, servesRecorder } from '../src/cpplus/live-video.js';
import { keyframeToJpeg } from '../src/cpplus/keyframe-jpeg.js';
import { buildGo2rtcConfig, CPPLUS_INPUT } from '../src/media/go2rtc.js';

const quiet = { info() {}, warn() {}, error() {} };
const LAN = Object.freeze({ id: 'c0ffee01', updatedAt: 't1', vendor: 'cpplus', host: '192.0.2.10', sdkPort: 25001, username: 'u', password: 'p' });
const RECORDERS = Object.freeze({
  [LAN.id]: LAN,
  aaaaaaa1: { ...LAN, id: 'aaaaaaa1', registrationId: 'NVR001', host: '' },
  bbbbbbb2: { ...LAN, id: 'bbbbbbb2', vendor: 'hikvision' },
});
const store = { get: (id) => RECORDERS[id] ?? null };

function fakeStreams() {
  const opened = [];
  const openStream = async (opts) => {
    if (opts.channel === 7) throw new Error('refused by recorder');
    const up = new EventEmitter();
    up.closed = false;
    up.stop = () => { if (!up.closed) { up.closed = true; up.emit('close'); } };
    up.opts = opts;
    opened.push(up);
    return up;
  };
  return { opened, openStream };
}

async function setup(t, extra = {}) {
  const streams = fakeStreams();
  const video = createCpplusVideo({
    store, cpplus: { acquire: async () => ({ fake: 'session' }) }, logger: quiet, idleMs: 30,
    openStream: streams.openStream, subChannelFor: () => async () => null, ...extra,
  });
  assert.equal(await video.start(), true);
  t.after(() => video.stop());
  const source = video.liveSource(LAN.id, '102');
  const url = new URL(source.slice('ffmpeg:'.length).split('#')[0]);
  return { video, streams, url };
}

const get = (url) => new Promise((resolve, reject) => {
  const req = http.get(url, (res) => resolve({ res, req }));
  req.on('error', reject);
});
const status = async (url) => { const { res } = await get(url); res.resume(); return res.statusCode; };
const waitFor = async (check, ms = 2000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
};
const packet = (frameNo, keyframe) => ({ frameNo, keyframe, video: true, codec: 'hevc', dhav: Buffer.from(`DHAV-${frameNo};`), data: Buffer.from([0, 0, 0, 1, frameNo]) });

test('liveSource is an ffmpeg source on the loopback address with a token, read with the cpplus input', async (t) => {
  const { video, url } = await setup(t);
  const source = video.liveSource(LAN.id, '102');
  assert.match(source, /^ffmpeg:http:\/\/127\.0\.0\.1:\d+\/cpplus-live\/c0ffee01\/102\?token=[\w-]{20,}#input=cpplus#video=copy$/);
  assert.equal(url.hostname, '127.0.0.1');
  assert.match(buildGo2rtcConfig('127.0.0.1:1984', { username: 'a', password: 'b' }), /\n {2}cpplus: "-fflags nobuffer .*-f dhav .*-i \{input\}"/);
  assert.match(CPPLUS_INPUT, /-f dhav/);
});

test('requests without the right token, or for recorders it does not serve, are refused', async (t) => {
  const { url, streams } = await setup(t);
  const at = (path, token) => `http://${url.host}${path}${token === undefined ? '' : `?token=${token}`}`;
  const token = url.searchParams.get('token');
  assert.equal(await status(at('/cpplus-live/c0ffee01/102')), 403);
  assert.equal(await status(at('/cpplus-live/c0ffee01/102', 'wrong')), 403);
  assert.equal(await status(at('/cpplus-live/c0ffee01/102', `${token}x`)), 403);
  assert.equal(await status(at('/cpplus-live/deadbeef/102', token)), 404);
  assert.equal(await status(at('/cpplus-live/aaaaaaa1/102', token)), 404, 'Auto Connect recorders are phase P2');
  assert.equal(await status(at('/cpplus-live/bbbbbbb2/102', token)), 404);
  assert.equal(await status(at('/cpplus-live/c0ffee01/109', token)), 404, 'unknown stream type');
  assert.equal(await status(at('/other', token)), 404);
  assert.equal(streams.opened.length, 0, 'nothing was started on the recorder');
});

test('one upstream feeds every go2rtc reader with DHAV bytes from a keyframe on', async (t) => {
  // Arrange
  const { url, streams } = await setup(t);
  const first = await new Promise((resolve) => {
    const req = http.get(url, resolve);
    waitFor(() => streams.opened.length === 1).then(() => {
      streams.opened[0].emit('packet', packet(1, false));
      streams.opened[0].emit('packet', packet(2, true));
    });
    t.after(() => req.destroy());
  });
  const bodyA = [];
  first.on('data', (d) => bodyA.push(String(d)));
  // Act: a second reader joins the running stream
  const { res: second, req: req2 } = await get(url);
  t.after(() => req2.destroy());
  const bodyB = [];
  second.on('data', (d) => bodyB.push(String(d)));
  streams.opened[0].emit('packet', packet(3, false));
  await waitFor(() => bodyA.join('').includes('DHAV-3') && bodyB.join('').includes('DHAV-3'));
  // Assert
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers['content-type'], 'video/x-dhav');
  assert.equal(bodyA.join(''), 'DHAV-2;DHAV-3;');
  assert.equal(bodyB.join(''), 'DHAV-2;DHAV-3;');
  assert.equal(streams.opened.length, 1);
  assert.deepEqual([streams.opened[0].opts.channel, streams.opened[0].opts.stream], [0, 1]);
});

test('the upstream stops after the last reader leaves', async (t) => {
  const { url, streams } = await setup(t);
  const responded = get(url);
  await waitFor(() => streams.opened.length === 1);
  streams.opened[0].emit('packet', packet(1, true));
  const { req } = await responded;
  req.destroy();
  await waitFor(() => streams.opened[0].closed, 1000);
});

test('a stream the recorder refuses answers 502', async (t) => {
  const { url } = await setup(t);
  assert.equal(await status(`http://${url.host}/cpplus-live/c0ffee01/801?${url.searchParams}`), 502);
});

test('a snapshot converts the next keyframe and leaves the stream for others to stop later', async (t) => {
  // Arrange
  const converted = [];
  const toJpeg = async (keyframe, opts) => { converted.push({ keyframe, opts }); return Buffer.from([0xff, 0xd8]); };
  const { video, streams } = await setup(t, { ffmpegBin: 'my-ffmpeg', toJpeg });
  // Act
  const pending = video.snapshot(LAN, '101');
  await waitFor(() => streams.opened.length === 1);
  streams.opened[0].emit('packet', packet(1, false));
  streams.opened[0].emit('packet', packet(2, true));
  const jpeg = await pending;
  // Assert
  assert.deepEqual([...jpeg], [0xff, 0xd8]);
  assert.equal(converted[0].keyframe.frameNo, 2);
  assert.equal(converted[0].opts.ffmpegBin, 'my-ffmpeg');
  assert.deepEqual([streams.opened[0].opts.channel, streams.opened[0].opts.stream], [0, 0]);
  await waitFor(() => streams.opened[0].closed, 1000);
});

test('a snapshot gives up when the stream cannot start, and refuses bad stream ids first', async (t) => {
  const { video, streams } = await setup(t, { toJpeg: async () => Buffer.alloc(0) });
  await assert.rejects(video.snapshot(LAN, '801'), (err) => err.code === 'UNREACHABLE' && /refused/.test(err.message));
  await assert.rejects(video.snapshot(LAN, '1; rm'), (err) => err.code === 'NOT_FOUND');
  const aborted = AbortSignal.abort();
  await assert.rejects(video.snapshot(LAN, '101', { signal: aborted }), (err) => err.code === 'CANCELLED');
  assert.equal(streams.opened.length, 0);
});

/** A fake ffmpeg process: records its input, answers with `output` and exit `code`. */
function fakeSpawn({ output = Buffer.from([0xff, 0xd8, 0xff, 0xd9]), code = 0, error = null } = {}) {
  const spawned = [];
  const spawn = (bin, args) => {
    const child = new EventEmitter();
    const input = [];
    child.stdout = new PassThrough();
    child.killed = false;
    child.kill = () => { child.killed = true; };
    child.stdin = new Writable({
      write(chunk, _e, cb) { input.push(chunk); cb(); },
      final(cb) {
        if (error) setImmediate(() => child.emit('error', error));
        else { child.stdout.end(output); setImmediate(() => child.emit('close', code)); }
        cb();
      },
    });
    spawned.push({ bin, args, input, child });
    return child;
  };
  return { spawn, spawned };
}

test('keyframeToJpeg pipes the keyframe through ffmpeg and returns the JPEG', async () => {
  const { spawn, spawned } = fakeSpawn();
  const jpeg = await keyframeToJpeg(packet(2, true), { ffmpegBin: 'my-ffmpeg', spawn });
  assert.deepEqual([...jpeg], [0xff, 0xd8, 0xff, 0xd9]);
  assert.equal(spawned[0].bin, 'my-ffmpeg');
  assert.deepEqual(spawned[0].args.slice(0, 7), ['-hide_banner', '-loglevel', 'error', '-f', 'hevc', '-i', 'pipe:0']);
  assert.deepEqual([...Buffer.concat(spawned[0].input)], [0, 0, 0, 1, 2]);
});

test('keyframeToJpeg explains a missing ffmpeg, bad output and unknown codecs', async () => {
  const missing = fakeSpawn({ error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) });
  await assert.rejects(keyframeToJpeg(packet(1, true), { ffmpegBin: 'x', spawn: missing.spawn }), (err) => err.code === 'NOT_FOUND' && /ffmpeg/.test(err.message));
  const garbage = fakeSpawn({ output: Buffer.from('nope'), code: 1 });
  await assert.rejects(keyframeToJpeg(packet(1, true), { ffmpegBin: 'x', spawn: garbage.spawn }), (err) => err.code === 'BAD_RESPONSE');
  await assert.rejects(keyframeToJpeg({ ...packet(1, true), codec: 'mjpeg' }, { ffmpegBin: 'x', spawn: garbage.spawn }), (err) => err.code === 'BAD_RESPONSE');
});

test('channelOf and servesRecorder', () => {
  assert.deepEqual({ ...channelOf('101') }, { channel: 0, stream: 0 });
  assert.deepEqual({ ...channelOf('1602') }, { channel: 15, stream: 1 });
  for (const bad of ['100', '104', '001', 'abc', '99']) assert.throws(() => channelOf(bad), (err) => err.code === 'NOT_FOUND', bad);
  assert.ok(servesRecorder(LAN));
  assert.ok(!servesRecorder(RECORDERS.aaaaaaa1));
  assert.ok(!servesRecorder({ ...LAN, host: '' }));
  assert.ok(!servesRecorder(null));
});

test('servesRecorder with Auto Connect: CP Plus by Registration ID, and "auto" ones once registered', () => {
  const auto = { ...RECORDERS.aaaaaaa1, vendor: 'auto' };
  const registered = (id) => id === 'NVR001';
  assert.ok(servesRecorder(RECORDERS.aaaaaaa1, { autoConnect: true }));
  assert.ok(servesRecorder({ ...RECORDERS.aaaaaaa1, host: '192.0.2.10' }, { autoConnect: true }), 'the Registration ID wins');
  assert.ok(!servesRecorder(auto, { autoConnect: true }));
  assert.ok(servesRecorder(auto, { autoConnect: true, registered }));
  assert.ok(!servesRecorder({ ...auto, vendor: 'hikvision' }, { autoConnect: true, registered }));
  assert.ok(servesRecorder(LAN, { autoConnect: true }));
});

test('without a sub-link registry the video server does not serve Auto Connect recorders', async (t) => {
  const { video } = await setup(t);
  assert.ok(!video.servesRecorder(RECORDERS.aaaaaaa1));
  const withLinks = createCpplusVideo({ store, cpplus: { acquire: async () => ({}) }, subLinks: {}, logger: quiet });
  assert.ok(withLinks.servesRecorder(RECORDERS.aaaaaaa1));
});

test('a stream over the recorder limit answers 503 and the tile can ask why', async (t) => {
  // Arrange: a limit of one video from this recorder.
  const { video, streams, url } = await setup(t, { maxStreams: 1, startGapMs: 0 });
  const firstReply = get(url); // 102
  await waitFor(() => streams.opened.length === 1);
  streams.opened[0].emit('packet', packet(1, true));
  const first = await firstReply;
  // Act
  const other = new URL(url);
  other.pathname = other.pathname.replace(/102$/, '201');
  const refused = await status(other);
  // Assert
  assert.equal(refused, 503);
  assert.equal(streams.opened.length, 1, 'the recorder was not asked for a second video');
  assert.equal(video.liveProblem(LAN.id, '201'), 'This recorder is already sending 1 video; close one to watch another.');
  assert.equal(video.liveProblem(LAN.id, '102'), null);
  first.req.destroy();
});

test('a still picture reuses the keyframe of a running stream', async (t) => {
  const toJpeg = async (keyframe) => Buffer.from([keyframe.frameNo]);
  const { video, streams, url } = await setup(t, { toJpeg, maxStreams: 1 });
  const viewerReply = get(url); // 102 runs for a viewer
  await waitFor(() => streams.opened.length === 1);
  streams.opened[0].emit('packet', packet(5, true));
  const viewer = await viewerReply;
  const jpeg = await video.snapshot(LAN, '102');
  assert.deepEqual([...jpeg], [5]);
  assert.equal(streams.opened.length, 1);
  viewer.req.destroy();
});
