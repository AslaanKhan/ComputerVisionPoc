// The per-recorder limit on simultaneous CP Plus videos and the one-after-another start-up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { busyError, createLiveHub } from '../src/cpplus/live-hub.js';

const quiet = { info() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise((r) => setImmediate(r));
const waitFor = async (check, ms = 2000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await sleep(2);
  }
};

function fakeUpstream() {
  const up = new EventEmitter();
  up.stops = 0;
  up.closed = false;
  up.stop = () => { up.stops += 1; if (!up.closed) { up.closed = true; up.emit('close'); } };
  up.packet = (frameNo, keyframe = false) => up.emit('packet', { frameNo, keyframe, video: true, dhav: Buffer.alloc(10) });
  return up;
}

function reader() {
  const r = { frames: [], ended: null, onPacket: (p) => r.frames.push(p.frameNo), onEnd: (err) => { r.ended = err ?? true; } };
  return r;
}

/**
 * A recorder of fake streams: records when each one was opened. With firstPicture, each
 * stream sends a keyframe (frame 0) right after it opens, as a camera does.
 */
function recorder({ firstPicture = true } = {}) {
  const opened = new Map();
  const openFor = (key) => async () => {
    const up = fakeUpstream();
    opened.set(key, { up, at: Date.now() });
    if (firstPicture) setImmediate(() => up.packet(0, true));
    return up;
  };
  return { opened, openFor };
}

const limited = (extra = {}) => createLiveHub({ logger: quiet, maxPerGroup: 2, viewerWaitMs: 40, ...extra });

test('busyError says in plain words how many videos the recorder already sends', () => {
  const err = busyError(2);
  assert.equal(err.code, 'BUSY');
  assert.equal(err.message, 'This recorder is already sending 2 videos; close one to watch another.');
  assert.equal(busyError(1).message, 'This recorder is already sending 1 video; close one to watch another.');
});

test('a viewer of a third stream of a full recorder is refused with the busy message', async () => {
  // Arrange
  const hub = limited();
  const rec = recorder();
  hub.join('n1:101', rec.openFor('101'), reader(), { group: 'n1' });
  hub.join('n1:201', rec.openFor('201'), reader(), { group: 'n1' });
  await waitFor(() => rec.opened.has('201'));
  // Act
  const third = reader();
  hub.join('n1:102', rec.openFor('102'), third, { group: 'n1' });
  await waitFor(() => third.ended);
  // Assert
  assert.equal(third.ended.code, 'BUSY');
  assert.equal(third.ended.message, 'This recorder is already sending 2 videos; close one to watch another.');
  assert.equal(rec.opened.has('102'), false, 'nothing was asked of the recorder');
  assert.deepEqual(hub.status().map((s) => s.key).sort(), ['n1:101', 'n1:201']);
  hub.stop();
});

test('another recorder has its own limit', async () => {
  const hub = limited();
  const rec = recorder();
  hub.join('n1:101', rec.openFor('a'), reader(), { group: 'n1' });
  hub.join('n1:201', rec.openFor('b'), reader(), { group: 'n1' });
  const other = reader();
  hub.join('n2:101', rec.openFor('c'), other, { group: 'n2' });
  await tick();
  assert.equal(rec.opened.has('c'), true);
  assert.equal(other.ended, null);
  hub.stop();
});

test('viewers of a stream that is already running are never refused', async () => {
  const hub = limited();
  const rec = recorder();
  hub.join('n1:101', rec.openFor('101'), reader(), { group: 'n1' });
  hub.join('n1:201', rec.openFor('201'), reader(), { group: 'n1' });
  await waitFor(() => rec.opened.has('201'));
  const extra = Array.from({ length: 5 }, () => reader());
  extra.forEach((r) => hub.join('n1:101', rec.openFor('again'), r, { group: 'n1' }));
  await sleep(60);
  rec.opened.get('101').up.packet(1, true);
  assert.ok(extra.every((r) => r.ended === null && r.frames.includes(1)));
  assert.equal(rec.opened.has('again'), false);
  hub.stop();
});

test('a stream nobody watches any more is stopped early to make room', async () => {
  const hub = limited({ idleMs: 60_000 });
  const rec = recorder();
  const leave = hub.join('n1:101', rec.openFor('101'), reader(), { group: 'n1' });
  hub.join('n1:201', rec.openFor('201'), reader(), { group: 'n1' });
  await waitFor(() => rec.opened.has('201'));
  leave(); // the tile moved to another camera: 101 lingers, unwatched
  const next = reader();
  hub.join('n1:102', rec.openFor('102'), next, { group: 'n1' });
  await tick();
  assert.equal(rec.opened.get('101').up.stops, 1);
  assert.equal(rec.opened.has('102'), true);
  assert.equal(next.ended, null);
  hub.stop();
});

test('a waiting viewer gets the place when one frees within the wait', async () => {
  const hub = limited({ viewerWaitMs: 500 });
  const rec = recorder();
  hub.join('n1:101', rec.openFor('101'), reader(), { group: 'n1' });
  const leave201 = hub.join('n1:201', rec.openFor('201'), reader(), { group: 'n1' });
  await waitFor(() => rec.opened.has('201'));
  const waiting = reader();
  hub.join('n1:102', rec.openFor('102'), waiting, { group: 'n1' });
  await tick();
  assert.equal(hub.status().find((s) => s.key === 'n1:102').waiting, true);
  // The 201 stream ends (here: by itself) and frees its place.
  rec.opened.get('201').up.stop();
  leave201();
  await waitFor(() => rec.opened.has('102'));
  assert.equal(waiting.ended, null);
  hub.stop();
});

test('a still picture waits for a free place instead of being refused', async () => {
  const hub = limited({ viewerWaitMs: 20 });
  const rec = recorder();
  hub.join('n1:101', rec.openFor('101'), reader(), { group: 'n1' });
  hub.join('n1:201', rec.openFor('201'), reader(), { group: 'n1' });
  await waitFor(() => rec.opened.has('201'));
  const still = reader();
  hub.join('n1:102', rec.openFor('102'), still, { group: 'n1', brief: true });
  await sleep(60); // longer than a viewer would wait
  assert.equal(still.ended, null);
  assert.equal(rec.opened.has('102'), false);
  rec.opened.get('101').up.stop();
  await waitFor(() => rec.opened.has('102'));
  await waitFor(() => still.frames.length > 0);
  assert.equal(still.frames[0], 0, 'it got the new stream\'s first picture');
  hub.stop();
});

test('a still picture that gives up while waiting leaves no trace', async () => {
  const hub = limited();
  const rec = recorder();
  hub.join('n1:101', rec.openFor('101'), reader(), { group: 'n1' });
  hub.join('n1:201', rec.openFor('201'), reader(), { group: 'n1' });
  await waitFor(() => rec.opened.has('201'));
  const leave = hub.join('n1:102', rec.openFor('102'), reader(), { group: 'n1', brief: true });
  leave();
  rec.opened.get('101').up.stop();
  await sleep(20);
  assert.equal(rec.opened.has('102'), false);
  assert.deepEqual(hub.status().map((s) => s.key), ['n1:201']);
  hub.stop();
});

test('a stream only still pictures used stops soon after the last one', async () => {
  const hub = limited({ idleMs: 60_000, briefIdleMs: 20 });
  const rec = recorder();
  const leave = hub.join('n1:101', rec.openFor('101'), reader(), { group: 'n1', brief: true });
  await tick();
  leave();
  await waitFor(() => rec.opened.get('101').up.stops === 1, 500);
});

test('streams of one recorder start one after another, a gap after the previous first picture', async () => {
  // Arrange: a 2×2 wall asks for four streams at once.
  const hub = createLiveHub({ logger: quiet, maxPerGroup: 4, startGapMs: 50 });
  const rec = recorder({ firstPicture: false });
  let inFlight = 0;
  let maxInFlight = 0;
  const openFor = (key) => async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await sleep(10); // the recorder's start steps
    inFlight -= 1;
    return rec.openFor(key)();
  };
  const keys = ['101', '201', '102', '202'];
  // Act
  keys.forEach((k) => hub.join(`n1:${k}`, openFor(k), reader(), { group: 'n1' }));
  const firstPictures = [];
  for (const k of keys) {
    await waitFor(() => rec.opened.has(k));
    await sleep(15); // the camera's first picture comes a little later
    firstPictures.push(Date.now());
    rec.opened.get(k).up.packet(1, true);
  }
  // Assert
  assert.equal(maxInFlight, 1, 'never two starts at once');
  for (let i = 1; i < keys.length; i += 1) {
    const opened = rec.opened.get(keys[i]).at;
    assert.ok(opened - firstPictures[i - 1] >= 45, `stream ${i + 1} started ${opened - firstPictures[i - 1]} ms after the previous first picture`);
  }
  hub.stop();
});

test('a start that never shows a picture holds the next one only for a while', async () => {
  const hub = createLiveHub({ logger: quiet, startGapMs: 0, firstFrameWaitMs: 40 });
  const rec = recorder({ firstPicture: false });
  hub.join('n1:101', rec.openFor('101'), reader(), { group: 'n1' });
  hub.join('n1:201', rec.openFor('201'), reader(), { group: 'n1' });
  await tick();
  assert.equal(rec.opened.has('201'), false);
  await waitFor(() => rec.opened.has('201'), 500);
  assert.ok(rec.opened.get('201').at - rec.opened.get('101').at >= 35);
  hub.stop();
});

test('a start that fails lets the next one go after the gap', async () => {
  const hub = createLiveHub({ logger: quiet, startGapMs: 30 });
  const rec = recorder();
  const failed = reader();
  hub.join('n1:101', async () => { throw new Error('refused'); }, failed, { group: 'n1' });
  hub.join('n1:201', rec.openFor('201'), reader(), { group: 'n1' });
  await waitFor(() => failed.ended);
  assert.equal(failed.ended.message, 'refused');
  await waitFor(() => rec.opened.has('201'), 500);
  hub.stop();
});
