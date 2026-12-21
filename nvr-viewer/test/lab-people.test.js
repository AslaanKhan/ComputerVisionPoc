import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPeopleTracker, personOfFace, predictBox } from '../public/js/lab/people.js';
import {
  BINS, bodyColors, colorBin, colorSimilarity, binName, colorWords, topColors, blendColors,
} from '../public/js/lab/appearance.js';

// Clothing histograms with all their weight in one bin (e.g. a red shirt, black trousers).
const hist = (bin) => Array.from({ length: BINS }, (_, i) => (i === bin ? 1 : 0));
const RED = colorBin(220, 20, 20);
const BLUE = colorBin(20, 40, 220);
const BLACK = colorBin(5, 5, 5);
const WHITE = colorBin(250, 250, 250);
const redShirt = { upper: hist(RED), lower: hist(BLACK) };
const blueShirt = { upper: hist(BLUE), lower: hist(WHITE) };

const person = (x, colors, extra = {}) => ({ x, y: 0.3, w: 0.08, h: 0.4, score: 0.9, colors, moving: true, ...extra });
const ids = (tracks) => tracks.map((t) => t.id);
const idAt = (tracks, colors) => tracks.find((t) => colorSimilarity(t.colors, colors) > 0.9)?.id;

test('colour bins name the usual clothing colours', () => {
  assert.equal(binName(RED), 'red');
  assert.equal(binName(colorBin(10, 20, 90)), 'dark blue');
  assert.equal(binName(BLACK), 'black');
  assert.equal(binName(WHITE), 'white');
  assert.equal(binName(colorBin(128, 128, 128)), 'grey');
});

test('bodyColors splits a person into a shirt and trousers histogram', () => {
  const w = 10;
  const h = 20;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const p = (y * w + x) * 4;
      rgba.set(y < h / 2 ? [220, 20, 20, 255] : [5, 5, 5, 255], p);
    }
  }
  const c = bodyColors(rgba, w, h);
  assert.equal(c.upper[RED], 1);
  assert.equal(c.lower[BLACK], 1);
  assert.deepEqual(topColors(c.upper), [{ c: 'red', p: 1 }]);
  assert.equal(colorWords(c), 'red top, black bottom');
  assert.equal(colorSimilarity(c, redShirt), 1);
  assert.equal(colorSimilarity(c, blueShirt), 0);
  assert.equal(colorSimilarity(c, null), null);
  assert.ok(Math.abs(blendColors(redShirt, blueShirt, 0.25).upper[BLUE] - 0.25) < 1e-9);
});

test('people are numbered once each and need two sightings (and movement) to be shown', () => {
  const people = createPeopleTracker();
  let t = people.update([person(0.1, redShirt), person(0.6, blueShirt)], { now: 0 });
  assert.deepEqual(ids(t), [1, 2]);
  assert.ok(t.every((p) => !p.confirmed));
  t = people.update([person(0.11, redShirt), person(0.61, blueShirt)], { now: 250 });
  assert.deepEqual(ids(t), [1, 2]);
  assert.ok(t.every((p) => p.confirmed));
  // A still "person" (a poster) the detector is only fairly sure of is never shown.
  const poster = createPeopleTracker();
  poster.update([person(0.5, null, { moving: false, score: 0.7 })], { now: 0 });
  assert.equal(poster.update([person(0.5, null, { moving: false, score: 0.7 })], { now: 300 })[0].confirmed, false);
});

test('crossing paths: each person keeps their number through the crossing', () => {
  const people = createPeopleTracker();
  // Red walks right, blue walks left; they meet in the middle and pass each other.
  const xs = [0.1, 0.2, 0.3, 0.4, 0.46, 0.52, 0.6, 0.7];
  let tracks = [];
  xs.forEach((x, i) => {
    const mirrored = 0.8 - x;
    tracks = people.update([person(x, redShirt), person(mirrored, blueShirt)], { now: i * 250 });
  });
  assert.equal(tracks.length, 2);
  assert.equal(idAt(tracks, redShirt), 1);
  assert.equal(idAt(tracks, blueShirt), 2);
  const red = tracks.find((p) => p.id === 1);
  assert.ok(red.x > 0.6, 'red ended on the right');
  assert.ok(red.vx > 0, 'and is known to be walking right');
});

test('crossing paths without clothes to go by: the predicted path keeps the numbers', () => {
  const people = createPeopleTracker();
  const xs = [0.1, 0.2, 0.3, 0.38, 0.46, 0.54, 0.62];
  let tracks = [];
  xs.forEach((x, i) => {
    tracks = people.update([person(x, null, { y: 0.3 }), person(0.8 - x, null, { y: 0.32 })], { now: i * 250 });
  });
  assert.ok(tracks.find((p) => p.id === 1).x > 0.5);
  assert.ok(tracks.find((p) => p.id === 2).x < 0.3);
});

test('two people merging into one box and splitting again keep their own numbers', () => {
  const people = createPeopleTracker();
  people.update([person(0.3, redShirt), person(0.5, blueShirt)], { now: 0 });
  people.update([person(0.32, redShirt), person(0.48, blueShirt)], { now: 250 });
  // Blue steps behind red: the detector sees only red for a second, though it looked there.
  for (const now of [500, 750, 1000, 1250]) {
    const t = people.update([person(0.38, redShirt)], { now });
    assert.ok(t.some((p) => p.id === 2), `blue is kept while hidden (${now} ms)`);
  }
  const split = people.update([person(0.36, redShirt), person(0.5, blueShirt)], { now: 1500 });
  assert.deepEqual(ids(split).sort(), [1, 2]);
  assert.equal(idAt(split, blueShirt), 2);
  assert.equal(people.issued(), 2, 'no new number was handed out');
});

test('someone leaving the picture briefly and coming back gets their number back', () => {
  const people = createPeopleTracker({ keepMs: 3000 });
  people.update([person(0.85, redShirt)], { now: 0 });
  people.update([person(0.9, redShirt)], { now: 250 });
  // Gone for 2 s (out of view: the looks did not cover where they went).
  people.update([], { now: 1250, looked: () => false });
  const back = people.update([person(0.88, redShirt)], { now: 2250 });
  assert.deepEqual(ids(back), [1]);
  // Someone else in different clothes at the same spot is a new person.
  const other = createPeopleTracker();
  other.update([person(0.85, redShirt)], { now: 0 });
  other.update([], { now: 1500, looked: () => false });
  assert.deepEqual(ids(other.update([person(0.85, blueShirt, { y: 0.1 })], { now: 2000 })), [1, 2]);
});

test('people are let go when gone too long, and confirmed ones are handed over for saving', () => {
  const people = createPeopleTracker({ keepMs: 3000 });
  people.update([person(0.2, redShirt)], { now: 0 });
  people.update([person(0.21, redShirt)], { now: 200 });
  people.update([person(0.6, blueShirt, { score: 0.6, moving: false })], { now: 300 }); // seen once: never confirmed
  people.tick(2000);
  assert.equal(people.takeEnded().length, 0);
  people.tick(4000);
  const ended = people.takeEnded();
  assert.deepEqual(ids(ended), [1]);
  assert.equal(people.raw().length, 0);
  assert.equal(people.takeEnded().length, 0, 'handed over once');
});

test('a person found by a look but not again is let go after three missed looks', () => {
  const people = createPeopleTracker();
  people.update([person(0.2, redShirt)], { now: 0 });
  people.update([person(0.2, redShirt)], { now: 200 });
  for (const now of [400, 800, 1200, 1800]) people.update([], { now });
  assert.equal(people.raw().length, 0);
});

test('a face is linked to the person whose head it is, and the person carries its group', () => {
  const people = createPeopleTracker();
  people.update([person(0.2, redShirt), person(0.24, blueShirt, { y: 0.35 })], { now: 0 });
  const list = people.raw();
  const face = { x: 0.225, y: 0.31, w: 0.03, h: 0.05 }; // top of the first person
  assert.equal(personOfFace(face, list), 1);
  assert.equal(personOfFace({ x: 0.22, y: 0.6, w: 0.03, h: 0.05 }, list), null, 'a face at belly height is nobody\'s head');
  people.linkFace(1, 'g_1');
  people.linkFace(1, 'g_2');
  people.linkFace(1, 'g_2');
  assert.equal(people.raw()[0].faceGroupId, 'g_2');
});

test('predictBox moves a box on by its speed, for at most a second', () => {
  const t = { x: 0.1, y: 0.2, w: 0.1, h: 0.2, vx: 0.0001, vy: 0, lastAt: 1000 };
  assert.ok(Math.abs(predictBox(t, 1500).x - 0.15) < 1e-9);
  assert.ok(Math.abs(predictBox(t, 9000).x - 0.2) < 1e-9);
});
