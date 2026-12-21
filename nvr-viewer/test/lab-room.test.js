import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanAreas, scanPicture, TILE_SHARE } from '../public/js/lab/room-scan.js';
import { createStillPicture } from '../public/js/lab/still-picture.js';
import { createInventory } from '../public/js/lab/inventory.js';
import { frameName } from '../public/js/lab/testset.js';

const box = (label, score, x, y, w = 0.1, h = 0.1) => ({ label, score, x, y, w, h });

test('scanAreas covers the whole picture with overlapping quarters', () => {
  const areas = scanAreas(2);
  assert.equal(areas.length, 5);
  assert.equal(areas[0], null);
  const quarters = areas.slice(1);
  const far = 1 - TILE_SHARE;
  const corners = quarters.map((a) => [a.x, a.y].map((v) => Math.round(v * 1000) / 1000));
  assert.deepEqual(corners, [[0, 0], [far, 0], [0, far], [far, far]].map((c) => c.map((v) => Math.round(v * 1000) / 1000)));
  for (const a of quarters) assert.ok(a.x + a.w <= 1 + 1e-9 && a.y + a.h <= 1 + 1e-9);
  assert.deepEqual(scanAreas(1), [null]);
});

test('scanPicture with the whole picture only returns the merged finds', async () => {
  const look = async () => ({ boxes: [box('chair', 0.6, 0.1, 0.1), box('chair', 0.9, 0.11, 0.1), box('desk', 0.7, 0.5, 0.5)], lightMs: 3 });
  const { detections, pictures, lightMs } = await scanPicture({ width: 100, height: 100 }, look, { grid: 1 });
  assert.equal(pictures, 1);
  assert.equal(lightMs, 3);
  assert.equal(detections.length, 2);
  assert.equal(detections.find((d) => d.label === 'chair').score, 0.9);
});

test('the still picture averages frames and leaves out moving pixels', () => {
  const still = createStillPicture(2, 1, { frames: 4 });
  const frame = (a, b) => new Uint8ClampedArray([a, a, a, 255, b, b, b, 255]);
  still.add(frame(100, 100));
  still.add(frame(200, 200), { data: new Uint8Array([0, 1]), width: 2, height: 1 });
  const out = still.toRGBA();
  assert.equal(out[0], 150); // averaged with the first frame
  assert.equal(out[4], 100); // moving there: left as it was
  assert.equal(out[3], 255);
  assert.equal(still.frames(), 2);
  still.reset();
  assert.equal(still.frames(), 0);
});

test('a pixel first seen moving is a stand-in, replaced in full by the first clear look', () => {
  const still = createStillPicture(1, 1, { frames: 8 });
  const px = (v) => new Uint8ClampedArray([v, v, v, 255]);
  still.add(px(250), { data: new Uint8Array([1]), width: 1, height: 1 }); // someone walking past
  assert.equal(still.toRGBA()[0], 250);
  still.add(px(40));
  assert.equal(still.toRGBA()[0], 40); // no ghost left behind
  still.add(px(250), { data: new Uint8Array([1]), width: 1, height: 1 });
  assert.equal(still.toRGBA()[0], 40); // once seen clear, moving pixels are left out
});

test('the still picture follows the last frames, not all of them', () => {
  const still = createStillPicture(1, 1, { frames: 2 });
  for (let i = 0; i < 10; i += 1) still.add(new Uint8ClampedArray([0, 0, 0, 255]));
  for (let i = 0; i < 6; i += 1) still.add(new Uint8ClampedArray([200, 200, 200, 255]));
  assert.ok(still.toRGBA()[0] > 195);
});

test('a moving-mask of another size is scaled to the picture', () => {
  const still = createStillPicture(4, 2, { frames: 2 });
  const grey = (v) => new Uint8ClampedArray(Array.from({ length: 8 }, () => [v, v, v, 255]).flat());
  still.add(grey(0));
  still.add(grey(100), { data: new Uint8Array([1, 0]), width: 2, height: 1 }); // left half moving
  const out = still.toRGBA();
  assert.deepEqual([out[0], out[4], out[8], out[12]], [0, 0, 50, 50]);
});

test('the inventory lists only sure finds and keeps their numbers across scans', () => {
  const inv = createInventory({ showScore: 0.5 });
  const first = inv.update([box('chair', 0.8, 0.1, 0.1), box('person', 0.3, 0.5, 0.5)]);
  assert.deepEqual(first.map((i) => i.label), ['chair']);
  const second = inv.update([box('chair', 0.7, 0.12, 0.1), box('desk', 0.6, 0.6, 0.6)]);
  assert.equal(second.length, 2);
  const chair = second.find((i) => i.label === 'chair');
  assert.equal(chair.id, first[0].id);
  assert.equal(chair.scans, 2);
  assert.ok(Math.abs(chair.x - 0.11) < 1e-9); // moved halfway: steady boxes
});

test('the inventory keeps a thing missed once, and drops it when missed twice', () => {
  const inv = createInventory({ showScore: 0.5 });
  inv.update([box('chair', 0.8, 0.1, 0.1)]);
  const once = inv.update([]);
  assert.equal(once.length, 1);
  assert.equal(once[0].missedScans, 1);
  assert.equal(inv.update([]).length, 0);
});

test('the inventory does not match different kinds or far boxes', () => {
  const inv = createInventory({ showScore: 0.5 });
  const [a] = inv.update([box('chair', 0.8, 0.1, 0.1)]);
  const next = inv.update([box('chair', 0.8, 0.6, 0.6), box('stool', 0.8, 0.1, 0.1)]);
  assert.ok(next.every((i) => i.id !== a.id || i.missedScans === 1));
  assert.equal(next.length, 3);
});

test('frameName is the camera and the moment, safe as a file name', () => {
  const name = frameName('Office Entry / Cam #3', new Date(2026, 11, 21, 1, 2, 3, 45));
  assert.equal(name, 'office-entry-cam-3-20261221-010203-045');
  assert.match(frameName('', new Date(2026, 0, 1)), /^camera-20260101-000000-000$/);
});
