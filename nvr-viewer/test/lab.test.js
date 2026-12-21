import test from 'node:test';
import assert from 'node:assert/strict';
import { analysisSize, createFrameBuffers, toGray } from '../public/js/lab/frames.js';
import {
  ON, cleanMask, createBackground, findRegions, frameDifference, learnBackground, mergeBoxes, subtractBackground,
} from '../public/js/lab/motion.js';
import { blockFlow, blockShift, wholeShift } from '../public/js/lab/flow.js';
import { createTracker, overlap } from '../public/js/lab/tracker.js';

const W = 64;
const H = 48;

/** A textured test picture (a checker-ish pattern), optionally shifted by (sx, sy). */
function scene(sx = 0, sy = 0) {
  const f = new Uint8Array(W * H);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const u = x - sx;
      const v = y - sy;
      f[y * W + x] = ((Math.floor(u / 3) + Math.floor(v / 5)) % 2 ? 200 : 40) + ((u * 7 + v * 13) % 23);
    }
  }
  return f;
}

/** A flat grey frame with a bright square. */
function square(x0, y0, size, w = W, h = H) {
  const f = new Uint8Array(w * h).fill(50);
  for (let y = y0; y < y0 + size; y += 1) for (let x = x0; x < x0 + size; x += 1) f[y * w + x] = 220;
  return f;
}

test('double buffering swaps the same two buffers and never makes new ones', () => {
  const frames = createFrameBuffers(8, 4);
  const a = frames.current;
  const b = frames.previous;
  frames.swap();
  assert.equal(frames.current, b);
  assert.equal(frames.previous, a);
  frames.swap();
  assert.equal(frames.current, a);
  assert.equal(frames.swaps, 2);
  assert.equal(frames.bytes, 32);
});

test('toGray weighs green most, like the eye', () => {
  const out = new Uint8Array(3);
  toGray(Uint8ClampedArray.from([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255]), out);
  assert.ok(out[1] > out[0] && out[0] > out[2], String(out));
  assert.deepEqual(analysisSize(1920, 1080, 320), { width: 320, height: 180 });
  assert.deepEqual(analysisSize(0, 0, 320), { width: 320, height: 180 });
});

test('frame differencing sees what changed, and nothing in a still scene', () => {
  const out = new Uint8Array(W * H);
  assert.equal(frameDifference(square(10, 10, 8), square(10, 10, 8), out, 25), 0);
  const changed = frameDifference(square(10, 10, 8), square(14, 10, 8), out, 25);
  assert.equal(changed, 2 * 4 * 8, 'the strips the square left and entered');
  assert.equal(out[10 * W + 15], 0, 'the overlap of old and new place did not change');
});

test('background subtraction keeps showing a thing that stopped moving', () => {
  const bg = createBackground(W * H);
  const empty = square(0, 0, 0);
  for (let i = 0; i < 5; i += 1) learnBackground(bg, empty, 0.2);
  const withThing = square(20, 20, 10);
  const fg = new Uint8Array(W * H);
  assert.equal(subtractBackground(bg, withThing, fg, 30), 100);
  // Standing still for a few frames: frame differencing would show nothing, the foreground stays.
  for (let i = 0; i < 5; i += 1) learnBackground(bg, withThing, 0.05, fg);
  assert.equal(subtractBackground(bg, withThing, fg, 30), 100, 'foreground pixels learn slowly');
  for (let i = 0; i < 400; i += 1) learnBackground(bg, withThing, 0.05);
  assert.equal(subtractBackground(bg, withThing, fg, 30), 0, 'in the end it becomes background');
});

test('cleaning drops single noisy pixels and keeps solid shapes', () => {
  const mask = new Uint8Array(W * H);
  mask[5 * W + 5] = ON; // speckle
  for (let y = 20; y < 30; y += 1) for (let x = 20; x < 30; x += 1) mask[y * W + x] = ON;
  const out = new Uint8Array(W * H);
  cleanMask(mask, W, H, new Uint8Array(W * H), out);
  assert.equal(out[5 * W + 5], 0);
  assert.equal(out[25 * W + 25], ON);
});

test('regions: one box per thing, tiny bits dropped, close parts joined', () => {
  const mask = new Uint8Array(W * H);
  const fill = (x0, y0, w, h) => { for (let y = y0; y < y0 + h; y += 1) for (let x = x0; x < x0 + w; x += 1) mask[y * W + x] = ON; };
  fill(2, 2, 10, 10); // a thing
  fill(40, 30, 6, 8); // a second thing, top part
  fill(40, 40, 6, 5); // its lower part, 2 px below
  fill(60, 2, 2, 2); // a tiny bit
  const work = { labels: new Int32Array(W * H), stack: new Int32Array(W * H) };
  const boxes = findRegions(mask, W, H, work, { minArea: 10, gap: 3 });
  assert.deepEqual(boxes.map(({ x, y, w, h }) => ({ x, y, w, h })), [
    { x: 2, y: 2, w: 10, h: 10 },
    { x: 40, y: 30, w: 6, h: 15 },
  ]);
  assert.equal(mergeBoxes([], 3).length, 0);
});

test('block matching finds how far a patch moved, as a mouse sensor does', () => {
  const before = scene();
  const after = scene(3, -2); // everything moved 3 right and 2 up
  const shift = blockShift(before, after, W, H, 24, 16, 16, 6);
  assert.deepEqual({ dx: shift.dx, dy: shift.dy }, { dx: 3, dy: -2 });
  assert.deepEqual(wholeShift(before, after, W, H), { dx: 3, dy: -2 });
  assert.deepEqual(wholeShift(before, before, W, H), { dx: 0, dy: 0 }, 'a still picture reports no movement');
  const flat = new Uint8Array(W * H).fill(90);
  assert.equal(blockShift(flat, flat, W, H, 8, 8, 16, 4), null, 'no texture, no answer (like a mouse on glass)');
});

test('flow arrows only where the mask says something moves', () => {
  const before = scene();
  const after = scene(2, 0);
  const all = blockFlow(before, after, W, H, { size: 16, search: 4, step: 1 });
  assert.ok(all.length > 0 && all.every((v) => v.dx === 2 && v.dy === 0), JSON.stringify(all));
  const mask = new Uint8Array(W * H); // only the top-left block "moves"
  for (let y = 0; y < 16; y += 1) for (let x = 0; x < 16; x += 1) mask[y * W + x] = ON;
  const masked = blockFlow(before, after, W, H, { size: 16, search: 4, step: 1, mask });
  assert.deepEqual(masked.map((v) => [v.x, v.y]), [[12, 12]], 'blocks start 4 px (the search range) from the edge');
});

test('tracking keeps numbers on the same things and gives new things new numbers', () => {
  const tracker = createTracker({ maxMissed: 2 });
  const person = (x) => ({ x, y: 0.3, w: 0.1, h: 0.3, label: 'person' });
  let tracks = tracker.update([person(0.1)]);
  assert.deepEqual(tracks.map((t) => t.id), [1]);
  tracks = tracker.update([person(0.13), { x: 0.7, y: 0.6, w: 0.1, h: 0.1, label: 'chair' }]);
  assert.deepEqual(tracks.map((t) => [t.id, t.label]), [[1, 'person'], [2, 'chair']]);
  tracks = tracker.update([person(0.16)]);
  assert.equal(tracks[0].trail.length, 2, 'a steady walk grows the path (it follows a smoothed point)');
  assert.deepEqual(tracks.map((t) => [t.id, t.missed]), [[1, 0], [2, 1]], 'the chair was not seen this time');
  tracker.update([person(0.19)]);
  tracks = tracker.update([person(0.22)]);
  assert.deepEqual(tracks.map((t) => t.id), [1], 'gone for too long: dropped');
  tracks = tracker.update([{ ...person(0.25), label: 'car' }]);
  assert.deepEqual(tracks.map((t) => [t.id, t.label]).sort(), [[1, 'person'], [3, 'car']], 'a different kind of thing is a new track');
  assert.equal(overlap({ x: 0, y: 0, w: 1, h: 1 }, { x: 2, y: 2, w: 1, h: 1 }), 0);
  assert.equal(overlap({ x: 0, y: 0, w: 1, h: 1 }, { x: 0, y: 0, w: 1, h: 1 }), 1);
});
