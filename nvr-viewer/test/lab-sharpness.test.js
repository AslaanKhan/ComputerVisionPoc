import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sharpnessScore, tenengrad, greyRows } from '../public/js/lab/sharpness.js';
import { createBestFrames, pickSpread, yawClass } from '../public/js/lab/best-frames.js';
import { bytesPerMinute, createSessionCap, pickStanding, pickSummary } from '../public/js/lab/frame-rank.js';

const W = 48;
const H = 80;

/** A person-like test card: a pattern of hard-edged blocks (seeded, so every run is the same). */
function card(width = W, height = H, { gain = 1, offset = 0 } = {}) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  let seed = 7;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const blocks = Array.from({ length: 64 }, () => 40 + rand() * 160);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const v = blocks[(Math.floor(y / 6) * 8 + Math.floor(x / 6)) % 64] * gain + offset;
      const p = (y * width + x) * 4;
      rgba[p] = v; rgba[p + 1] = v; rgba[p + 2] = v; rgba[p + 3] = 255;
    }
  }
  return rgba;
}

/** A box blur of `radius` pixels (as a moving or out-of-focus camera smears edges). */
function blurred(rgba, width, height, radius) {
  const out = new Uint8ClampedArray(rgba.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      let n = 0;
      for (let dy = -radius; dy <= radius; dy += 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
          const xx = Math.min(width - 1, Math.max(0, x + dx));
          const yy = Math.min(height - 1, Math.max(0, y + dy));
          sum += rgba[(yy * width + xx) * 4]; n += 1;
        }
      }
      const p = (y * width + x) * 4;
      out[p] = sum / n; out[p + 1] = sum / n; out[p + 2] = sum / n; out[p + 3] = 255;
    }
  }
  return out;
}

test('a sharp picture scores clearly higher than the same picture blurred', () => {
  const sharp = sharpnessScore(card(), W, H);
  const soft = sharpnessScore(blurred(card(), W, H, 1), W, H);
  const softer = sharpnessScore(blurred(card(), W, H, 3), W, H);
  assert.ok(sharp > soft * 1.5, `${sharp} vs ${soft}`);
  assert.ok(soft > softer, `${soft} vs ${softer}`);
});

test('the score does not change with brightness or contrast', () => {
  const normal = sharpnessScore(card(), W, H);
  const dim = sharpnessScore(card(W, H, { gain: 0.5, offset: 10 }), W, H);
  assert.ok(Math.abs(normal - dim) / normal < 0.05, `${normal} vs ${dim}`);
});

test('a flat picture scores 0, and the score can judge only part of the rows', () => {
  const flat = new Uint8ClampedArray(W * H * 4).fill(128);
  assert.equal(sharpnessScore(flat, W, H), 0);
  // Top half sharp, bottom half flat: the top half alone is sharp, the bottom alone is flat.
  const half = card();
  half.fill(100, (H / 2) * W * 4);
  assert.ok(sharpnessScore(half, W, H, { top: 0, bottom: 0.5 }) > 0);
  assert.equal(sharpnessScore(half, W, H, { top: 0.55, bottom: 1 }), 0);
  assert.equal(greyRows(half, W, H, { top: 0, bottom: 0.5 }).height, H / 2);
  assert.equal(tenengrad(new Float32Array(4), 2, 2), 0);
});

const frame = (seq, at, sharpness, extra = {}) => ({ seq, at, sharpness, ...extra });

test('the ring keeps the sharpest few frames of each person and hands back the rest', () => {
  const ring = createBestFrames({ windowMs: 1000, perTrack: 2, maxTotal: 10 });
  assert.deepEqual(ring.offer(1, frame(1, 0, 5)).evicted, []);
  assert.equal(ring.offer(1, frame(2, 40, 9)).kept, true);
  const weak = ring.offer(1, frame(3, 80, 4));
  assert.equal(weak.kept, false);
  assert.deepEqual(weak.evicted.map((e) => e.seq), [3]);
  const strong = ring.offer(1, frame(4, 120, 7));
  assert.equal(strong.kept, true);
  assert.deepEqual(strong.evicted.map((e) => e.seq), [1]);
  assert.equal(ring.best(1, 130).seq, 2);
  assert.equal(ring.wouldKeep(1, 6, 130), false);
  assert.equal(ring.wouldKeep(1, 8, 130), true);
});

test('the ring lets old frames go, limits the total, and forgets people no longer followed', () => {
  const ring = createBestFrames({ windowMs: 500, perTrack: 3, maxTotal: 4 });
  ring.offer(1, frame(1, 0, 9));
  ring.offer(1, frame(2, 100, 3));
  const later = ring.offer(1, frame(3, 700, 2)); // the first two are older than 500 ms by now
  assert.deepEqual(later.evicted.map((e) => e.seq).sort(), [1, 2]);
  assert.equal(ring.best(1, 700).seq, 3);
  assert.equal(ring.best(1, 1300), null); // too old for a best
  ring.offer(2, frame(4, 710, 5));
  ring.offer(2, frame(5, 720, 6));
  ring.offer(3, frame(6, 730, 5));
  const over = ring.offer(3, frame(7, 740, 6)); // five in all: the oldest goes
  assert.deepEqual(over.evicted.map((e) => e.seq), [3]);
  assert.equal(ring.size(), 4);
  assert.deepEqual(ring.keepOnly(new Set([2])).map((e) => e.seq).sort(), [6, 7]);
  assert.deepEqual(ring.clear().map((e) => e.seq).sort(), [4, 5]);
  assert.equal(ring.size(), 0);
});

test('pictures are picked best first, at least a second apart, preferring new face angles', () => {
  const c = (at, quality, angle = null) => ({ at, quality, angle });
  const list = [c(0, 5), c(300, 9), c(900, 8), c(1400, 7), c(2600, 4), c(3000, 6, 'left'), c(3100, 6.5)];
  const picked = pickSpread(list, { count: 3, minGapMs: 1000 });
  assert.deepEqual(picked.map((p) => p.at), [300, 1400, 3000]); // 3000 (left) beats 3100 for its new angle
  assert.equal(pickSpread([], { count: 3 }).length, 0);
  assert.equal(pickSpread([c(0, 1), c(10, 2)], { count: 5, minGapMs: 1000 }).length, 1);
});

test('face angle from landmarks', () => {
  const front = [[30, 40], [70, 40], [50, 60], [35, 80], [65, 80]];
  assert.equal(yawClass(front), 'front');
  assert.equal(yawClass(front.map((p, i) => (i === 2 ? [62, 60] : p))), 'left');
  assert.equal(yawClass(front.map((p, i) => (i === 2 ? [38, 60] : p))), 'right');
  assert.equal(yawClass(null), null);
});

test('a pick is ranked among all its frames', () => {
  const all = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.deepEqual(pickStanding(all, 10), { rank: 1, of: 10, sharperThan: 1, top: true });
  assert.deepEqual(pickStanding(all, 1), { rank: 10, of: 10, sharperThan: 0, top: false });
  assert.equal(pickStanding(all, 6).sharperThan, 5 / 9);
  assert.equal(pickStanding([4], 4).sharperThan, 1);
});

test('the summary averages picks by kind and leaves out picks of dropped frames', () => {
  const frames = Array.from({ length: 20 }, (_, i) => ({ seq: i, sharpness: i }));
  const tracks = [
    { frames, picks: [{ seq: 19, kind: 'face' }, { seq: 9, kind: 'face' }, { seq: 4, kind: 'face-now' }, { seq: 99, kind: 'face' }] },
    { frames: [{ seq: 1, sharpness: 3 }, { seq: 2, sharpness: 5 }], picks: [{ seq: 1, kind: 'face-now' }] },
  ];
  const s = pickSummary(tracks);
  assert.equal(s.face.picks, 2);
  assert.equal(s.face.avgRank, (1 + 11) / 2);
  assert.equal(s.face.topShare, 0.5);
  assert.ok(Math.abs(s.face.avgSharperThan - (1 + 9 / 19) / 2) < 1e-9);
  assert.equal(s['face-now'].picks, 2);
  assert.equal(s['face-now'].avgSharperThan, (4 / 19 + 0) / 2);
});

test('a test session stops itself after its time and estimates its disk use', () => {
  const cap = createSessionCap({ startedAt: 0, maxMs: 15 * 60000 });
  assert.equal(cap.open(60000), true);
  cap.saved(10000);
  cap.saved(12000);
  cap.dropped(3);
  const s = cap.status(60000);
  assert.deepEqual([s.saved, s.dropped, s.bytes, s.stopped, s.bytesPerMinute], [2, 3, 22000, null, 22000]);
  assert.equal(cap.open(15 * 60000), false);
  assert.equal(cap.status(16 * 60000).stopped, 'time');
  assert.equal(cap.status(16 * 60000).leftMs, 0);
  assert.equal(bytesPerMinute({ fps: 25, people: 2, kbPerCrop: 10 }), 25 * 60 * 2 * 10 * 1024);
  const asked = createSessionCap({ startedAt: 0, maxMs: 1000 });
  asked.stop();
  assert.equal(asked.open(10), false);
  assert.equal(asked.status(10).stopped, 'asked');
});
