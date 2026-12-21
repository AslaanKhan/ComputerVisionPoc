// Browser side of quick starts: which stream a tile plays, and the timing it reports.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tileQuality, HIGH_QUALITY_MAX_TILES } from '../public/js/wall.js';
import { bufferLagMs, createLiveTiming } from '../public/js/live-timing.js';

test('Standard quality plays the sub stream on every tile', () => {
  assert.equal(tileQuality('sub', { layout: 4, slot: 0, mainSlot: -1 }), 'sub');
  assert.equal(tileQuality('sub', { layout: 1, slot: 0, mainSlot: -1 }), 'sub');
});

test('High quality plays the main stream on a single camera and on grids of up to four', () => {
  assert.equal(HIGH_QUALITY_MAX_TILES, 4);
  assert.equal(tileQuality('main', { layout: 1, slot: 0, mainSlot: -1 }), 'main');
  assert.equal(tileQuality('main', { layout: 4, slot: 3, mainSlot: -1 }), 'main');
});

test('High quality on bigger grids keeps small tiles on the sub stream', () => {
  assert.equal(tileQuality('main', { layout: 9, slot: 0, mainSlot: -1 }), 'sub');
  assert.equal(tileQuality('main', { layout: 16, slot: 15, mainSlot: -1 }), 'sub');
});

test('in a "one big + small" layout only the big tile plays the main stream', () => {
  assert.equal(tileQuality('main', { layout: 4, slot: 0, mainSlot: 0 }), 'main');
  assert.equal(tileQuality('main', { layout: 4, slot: 2, mainSlot: 0 }), 'sub');
  assert.equal(tileQuality('main', { layout: 8, slot: 0, mainSlot: 0 }), 'main');
  assert.equal(tileQuality('main', { layout: 8, slot: 5, mainSlot: 0 }), 'sub');
});

test('buffer lag: how far behind the newest received video the player shows', () => {
  const buffered = (end) => ({ length: 1, end: () => end });
  assert.equal(bufferLagMs({ buffered: buffered(12.5), currentTime: 11.2 }), 1300);
  assert.equal(bufferLagMs({ buffered: { length: 0, end: () => 0 }, currentTime: 0 }), null);
  assert.equal(bufferLagMs(null), null);
  assert.equal(bufferLagMs({ buffered: buffered(5), currentTime: 6 }), 0, 'never negative');
});

test('a tile reports its first picture once per start, then one buffer sample', async () => {
  const sent = [];
  let t = 100;
  const timers = [];
  const timing = createLiveTiming({
    now: () => t, send: (body) => sent.push(body), later: (fn, ms) => timers.push({ fn, ms }),
  });
  const frame = {};
  timing.started(frame);
  t = 2_600;
  const video = { buffered: { length: 1, end: () => 30 }, currentTime: 29.1 };
  timing.firstFrame(frame, 'nvr_0a1b2c3d_102', () => video);
  timing.firstFrame(frame, 'nvr_0a1b2c3d_102', () => video); // the same start again: ignored
  assert.deepEqual(sent, [{ stream: 'nvr_0a1b2c3d_102', firstFrameMs: 2500 }]);
  assert.equal(timers.length, 1);
  timers[0].fn();
  assert.deepEqual(sent[1], { stream: 'nvr_0a1b2c3d_102', bufferMs: 900 });
  timing.firstFrame({}, 'nvr_0a1b2c3d_102', () => video); // never started: nothing to report
  assert.equal(sent.length, 2);
});

test('the start-times table says each stream in words', async () => {
  const { formatSpread, streamLabel, startsText, clockText } = await import('../public/js/diag-live.js');
  assert.equal(formatSpread(null), '–');
  assert.equal(formatSpread({ last: 1800, median: 1800, p90: 1800 }), '1.8 s');
  assert.equal(formatSpread({ last: 2100, median: 1800, p90: 2100 }), '1.8 s (last 2.1 s)');
  assert.equal(streamLabel({ stream: 'nvr_0a1b2c3d_302', recorder: 'Shop', cameraNo: 3, quality: 'sub' }), 'Shop · camera 3 · sub');
  assert.equal(streamLabel({ stream: 'nvr_0a1b2c3d_302' }), 'nvr_0a1b2c3d_302');
  assert.equal(startsText({ starts: 4, warmStarts: 1, failed: 1 }), '4 (1 warm, 1 without video)');
  assert.equal(startsText({ starts: 2, warmStarts: 0, failed: 0 }), '2');
  assert.match(clockText(new Date(2026, 0, 1, 9, 5, 7, 42)), /^0?9:05:07\.042$/);
});
