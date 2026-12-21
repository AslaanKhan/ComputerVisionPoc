// CP Plus still pictures when every video place of the recorder is taken: a picture comes from
// a running stream of the same camera when there is one, otherwise a clear "busy" message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { createCpplusVideo } from '../src/cpplus/live-video.js';
import { createLiveHub } from '../src/cpplus/live-hub.js';

const quiet = { info() {}, warn() {}, error() {} };
const LAN = Object.freeze({ id: 'c0ffee01', updatedAt: 't1', vendor: 'cpplus', host: '192.0.2.10', sdkPort: 25001, username: 'u', password: 'p' });
const store = { get: (id) => (id === LAN.id ? LAN : null) };
const packet = (frameNo, keyframe) => ({ frameNo, keyframe, video: true, codec: 'hevc', dhav: Buffer.from(`D${frameNo}`), data: Buffer.from([frameNo]) });
const waitFor = async (check, ms = 2000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
};

async function setup(t, extra = {}) {
  const opened = [];
  const openStream = async (opts) => {
    const up = new EventEmitter();
    up.closed = false;
    up.stop = () => { if (!up.closed) { up.closed = true; up.emit('close'); } };
    up.opts = opts;
    opened.push(up);
    return up;
  };
  const video = createCpplusVideo({
    store, cpplus: { acquire: async () => ({}) }, logger: quiet, idleMs: 30, openStream,
    subChannelFor: () => async () => null, toJpeg: async (k) => Buffer.from([k.frameNo]), ...extra,
  });
  assert.equal(await video.start(), true);
  t.after(() => video.stop());
  const source = video.liveSource(LAN.id, '101');
  const base = new URL(source.slice('ffmpeg:'.length).split('#')[0]);
  const watch = (streamId) => new Promise((resolve, reject) => {
    const url = new URL(base);
    url.pathname = url.pathname.replace(/101$/, streamId);
    const req = http.get(url, (res) => resolve({ res, req }));
    req.on('error', reject);
    t.after(() => req.destroy());
  });
  return { video, opened, watch };
}

test('the hub tells whether a stream already has a picture to give', async () => {
  const hub = createLiveHub({ logger: quiet });
  const up = new EventEmitter();
  up.stop = () => {};
  hub.join('k', async () => up, { onPacket() {}, onEnd() {} });
  await waitFor(() => hub.status()[0]?.running);
  assert.equal(hub.status()[0].hasPicture, false);
  up.emit('packet', packet(1, true));
  assert.equal(hub.status()[0].hasPicture, true);
  hub.stop();
});

test('a still picture of the sub stream comes from the running main stream of the same camera', async (t) => {
  // Arrange: one place only, taken by a viewer of camera 1's main stream
  const { video, opened, watch } = await setup(t, { maxStreams: 1 });
  const viewer = watch('101');
  await waitFor(() => opened.length === 1);
  opened[0].emit('packet', packet(7, true));
  await viewer;
  // Act
  const jpeg = await video.snapshot(LAN, '102');
  // Assert
  assert.deepEqual([...jpeg], [7]);
  assert.equal(opened.length, 1, 'the recorder was not asked for another stream');
});

test('a still picture prefers its own stream when that one is running', async (t) => {
  const { video, opened, watch } = await setup(t, { maxStreams: 2 });
  const main = watch('101');
  await waitFor(() => opened.length === 1);
  opened[0].emit('packet', packet(1, true));
  await main;
  const sub = watch('102');
  await waitFor(() => opened.length === 2);
  opened[1].emit('packet', packet(2, true));
  await sub;
  const jpeg = await video.snapshot(LAN, '102');
  assert.deepEqual([...jpeg], [2]);
});

test('with every place taken by other cameras, a still picture says so plainly', async (t) => {
  // Arrange: the only place is taken by camera 2
  const { video, opened, watch } = await setup(t, { maxStreams: 1, snapshotWaitMs: 60 });
  const viewer = watch('201');
  await waitFor(() => opened.length === 1);
  opened[0].emit('packet', packet(1, true));
  await viewer;
  // Act + Assert
  await assert.rejects(video.snapshot(LAN, '101'), (err) => {
    assert.equal(err.code, 'BUSY');
    assert.equal(err.message, 'No picture: this recorder is already sending 1 video, its most at once. Close a camera and try again.');
    return true;
  });
  assert.equal(opened.length, 1, 'nothing more was asked of the recorder');
});

test('a camera that is slow to send its first picture still gets the old message', async (t) => {
  const { video, opened } = await setup(t, { snapshotWaitMs: 60 });
  await assert.rejects(video.snapshot(LAN, '101'), (err) => err.code === 'TIMEOUT' && /hasn't sent a picture yet/.test(err.message));
  assert.equal(opened.length, 1);
});
