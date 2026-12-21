import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALIGN_TEMPLATE, cosine, decodeYunet, faceAreas, facesWhy, faceToFrame, headArea, looksLikeFace,
  normalise, pickPeople, sharpness, similarityTransform, suppress, toSfaceInput, toYunetInput,
} from '../public/js/lab/faces.js';

test('YuNet input is blue, green, red planes; SFace input is red, green, blue planes', () => {
  const px = new Uint8ClampedArray([10, 20, 30, 255]);
  assert.deepEqual([...toYunetInput(px, 1)], [30, 20, 10]);
  const face = new Uint8ClampedArray(112 * 112 * 4).fill(0);
  face.set([10, 20, 30, 255]);
  const s = toSfaceInput(face);
  assert.deepEqual([s[0], s[112 * 112], s[2 * 112 * 112]], [10, 20, 30]);
});

test('decodeYunet finds a face from one confident cell, with its box and landmarks', () => {
  const size = 32; // tiny grid: stride 8 → 4 × 4 cells, 16 → 2 × 2, 32 → 1 × 1
  const out = {};
  for (const s of [8, 16, 32]) {
    const cells = (size / s) ** 2;
    out[`cls_${s}`] = new Float32Array(cells);
    out[`obj_${s}`] = new Float32Array(cells);
    out[`bbox_${s}`] = new Float32Array(cells * 4);
    out[`kps_${s}`] = new Float32Array(cells * 10);
  }
  const i = 1 * 4 + 2; // stride 8, row 1, column 2
  out.cls_8[i] = 0.9; out.obj_8[i] = 0.9;
  out.bbox_8.set([0.5, 0.5, Math.log(2), Math.log(3)], i * 4);
  out.kps_8.set([0, 0, 1, 0, 0.5, 0.5, 0, 1, 1, 1], i * 10);
  const [face, ...rest] = decodeYunet(out, { size });
  assert.equal(rest.length, 0);
  assert.ok(Math.abs(face.score - 0.9) < 1e-6);
  assert.deepEqual([face.x, face.y, face.w, face.h].map((v) => Math.round(v * 1000) / 1000 + 0), [12, 0, 16, 24]);
  assert.deepEqual(face.landmarks[0], [16, 8]);
  assert.deepEqual(face.landmarks[4], [24, 16]);
});

test('suppress keeps the surest of overlapping faces', () => {
  const kept = suppress([{ x: 0, y: 0, w: 10, h: 10, score: 0.7 }, { x: 1, y: 1, w: 10, h: 10, score: 0.9 }, { x: 50, y: 50, w: 10, h: 10, score: 0.8 }]);
  assert.deepEqual(kept.map((f) => f.score), [0.9, 0.8]);
});

test('similarityTransform recovers a known rotation, scale and shift', () => {
  const angle = 0.3;
  const scale = 1.7;
  const [a0, b0] = [scale * Math.cos(angle), scale * Math.sin(angle)];
  const src = ALIGN_TEMPLATE.map(([x, y]) => [x, y]);
  const dst = src.map(([x, y]) => [a0 * x - b0 * y + 5, b0 * x + a0 * y - 7]);
  const [a, b, tx, ty] = similarityTransform(src, dst);
  assert.ok(Math.abs(a - a0) < 1e-9 && Math.abs(b - b0) < 1e-9);
  assert.ok(Math.abs(tx - 5) < 1e-6 && Math.abs(ty + 7) < 1e-6);
});

test('cosine of normalised vectors: 1 for the same direction, 0 for perpendicular', () => {
  assert.ok(Math.abs(cosine(normalise([3, 4]), normalise([6, 8])) - 1) < 1e-6);
  assert.ok(Math.abs(cosine(normalise([1, 0]), normalise([0, 5]))) < 1e-6);
});

test('sharpness is higher for a sharp edge than for a flat picture', () => {
  const w = 8;
  const flat = new Uint8ClampedArray(w * w * 4).fill(128);
  const edge = new Uint8ClampedArray(w * w * 4);
  for (let i = 0; i < w * w; i += 1) edge.fill(i % w < 4 ? 0 : 255, i * 4, i * 4 + 4);
  assert.equal(sharpness(flat, w, w), 0);
  assert.ok(sharpness(edge, w, w) > 1000);
});

const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;
// A front view: the standard face's landmarks in a 112 × 112 box.
const front = { x: 0, y: 0, w: 112, h: 112, landmarks: ALIGN_TEMPLATE.map((p) => [...p]) };

test('looksLikeFace accepts a front view, tilted or not, and rejects jumbled or mirrored landmarks', () => {
  assert.equal(looksLikeFace(front), true);
  const turn = (deg) => {
    const r = (deg * Math.PI) / 180;
    return { ...front, landmarks: front.landmarks.map(([x, y]) => [56 + (x - 56) * Math.cos(r) - (y - 56) * Math.sin(r), 56 + (x - 56) * Math.sin(r) + (y - 56) * Math.cos(r)]) };
  };
  assert.equal(looksLikeFace(turn(25)), true);
  assert.equal(looksLikeFace(turn(-25)), true);
  assert.equal(looksLikeFace(turn(180)), false); // upside down: eyes swap sides
  const [e1, e2, n, m1, m2] = front.landmarks;
  assert.equal(looksLikeFace({ ...front, landmarks: [e1, e2, n, [m1[0], 40], [m2[0], 40]] }), false); // mouth above the eyes
  assert.equal(looksLikeFace({ ...front, landmarks: [e1, e2, [56, 100], m1, m2] }), false); // nose below the mouth
  assert.equal(looksLikeFace({ ...front, w: 400 }), false); // eyes far too close for the box
});

test('faceToFrame maps a face from a close-up back to the whole frame', () => {
  const crop = { x: 0.5, y: 0.25, w: 0.25, h: 0.5 };
  const f = faceToFrame({ x: 100, y: 50, w: 40, h: 60, landmarks: [[120, 80]] }, crop, { width: 400, height: 200 });
  assert.ok(near(f.x, 0.5 + 0.0625) && near(f.y, 0.25 + 0.125) && near(f.w, 0.025) && near(f.h, 0.15));
  assert.ok(near(f.landmarks[0][0], 0.5 + 0.075) && near(f.landmarks[0][1], 0.25 + 0.2));
});

test('headArea cuts the top of a person, about square in pixels, inside the frame', () => {
  const person = { x: 0.5, y: 0.2, w: 0.05, h: 0.5 }; // 96 × 540 px in a 1920 × 1080 frame
  const head = headArea(person, 1920, 1080);
  const side = 0.4 * 540;
  assert.ok(near(head.w * 1920, side) && near(head.h * 1080, side));
  assert.ok(near((head.x + head.w / 2) * 1920, 0.525 * 1920));
  assert.ok(head.y < person.y && head.y + head.h > person.y); // starts a little above the box
  const corner = headArea({ x: 0.99, y: 0, w: 0.01, h: 0.1 }, 1920, 1080);
  assert.ok(corner.x + corner.w <= 1 + 1e-9 && corner.y >= 0);
  assert.ok(near(corner.w * 1920, 48)); // never smaller than 48 px
});

test('faceAreas picks the biggest moving areas, each once, with their numbers', () => {
  const areas = [
    { id: 1, x: 0.1, y: 0.1, w: 0.1, h: 0.2 },
    { id: 2, x: 0.11, y: 0.11, w: 0.09, h: 0.19 }, // inside area 1's close-up
    { id: 3, x: 0.7, y: 0.6, w: 0.05, h: 0.1 },
    { id: 4, x: 0.4, y: 0.4, w: 0.3, h: 0.3, missed: 2 }, // gone this frame
  ];
  assert.deepEqual(faceAreas(areas).map((a) => a.id), [1, 3]);
});

test('pickPeople gives every person a turn, never-looked first', () => {
  const people = [{ key: 'a' }, { key: 'b' }, { key: 'c' }];
  assert.deepEqual(pickPeople(people, new Map([['a', 5], ['b', 1]]), 2).map((p) => p.key), ['c', 'b']);
});

test('facesWhy says what the looks found when nothing was read', () => {
  assert.equal(facesWhy({}), 'No faces read yet.');
  assert.equal(facesWhy({ looks: 3 }), 'No faces seen yet (3 looks).');
  assert.equal(facesWhy({ looks: 9, seen: 5, small: 3, turned: 2 }), 'No faces read yet: 5 seen (3 too small, 2 turned away or not a face).');
});
