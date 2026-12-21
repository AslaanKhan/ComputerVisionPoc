import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KIND_NAMES, sizeFor, toInput } from '../public/js/lab/rfdetr.js';
import { decode, decodeBest } from '../public/js/lab/dfine.js';
import { CHOICES, DEFAULT_CHOICE, loadChoice, normalChoice, saveChoice, STORAGE_KEY } from '../public/js/lab/detector-choice.js';
import { createTurns } from '../public/js/lab/turns.js';

test('RF-DETR input: value / 255, then ImageNet mean and spread, as R, G, B planes', () => {
  const rgba = new Uint8ClampedArray([0, 128, 255, 255, 124, 116, 104, 0, 255, 0, 0, 9, 1, 2, 3, 4]); // 2 × 2
  const out = toInput(rgba, new Float32Array(12), 2);
  const want = (v, c) => (v / 255 - [0.485, 0.456, 0.406][c]) / [0.229, 0.224, 0.225][c];
  for (let i = 0; i < 4; i += 1) {
    for (let c = 0; c < 3; c += 1) assert.ok(Math.abs(out[c * 4 + i] - want(rgba[i * 4 + c], c)) < 1e-6, `pixel ${i} plane ${c}`);
  }
  assert.ok(Math.abs(out[0] - -2.1179) < 1e-3, 'black red is about -2.12');
});

test('RF-DETR kinds are COCO category ids: person is 1, gaps have no name', () => {
  assert.equal(KIND_NAMES.length, 91);
  assert.equal(KIND_NAMES[1], 'person');
  assert.equal(KIND_NAMES[62], 'chair');
  assert.equal(KIND_NAMES[72], 'tv');
  assert.equal(KIND_NAMES[77], 'cell phone');
  assert.equal(KIND_NAMES[12], '');
  assert.equal(KIND_NAMES[0], '');
});

test('RF-DETR outputs decode with the D-FINE decoders; a guess of a nameless kind is dropped', () => {
  const kinds = 91;
  const logits = new Float32Array(2 * kinds).fill(-9);
  logits[1] = 3; // guess 0: person, sure
  logits[kinds + 12] = 3; // guess 1: kind 12 has no name
  const boxes = new Float32Array([0.5, 0.5, 0.2, 0.4, 0.1, 0.1, 0.1, 0.1]);
  const found = decode(logits, boxes, 2, kinds, KIND_NAMES, 0.2);
  assert.equal(found.length, 1);
  assert.equal(found[0].label, 'person');
  assert.ok(Math.abs(found[0].x - 0.4) < 1e-6 && Math.abs(found[0].h - 0.4) < 1e-6);
  const best = decodeBest(new Float32Array([3, 3]), new Float32Array([1, 12]), boxes, 2, KIND_NAMES, 0.2);
  assert.deepEqual(best.map((d) => d.label), ['person']);
});

test('RF-DETR sizes: whole-picture looks at the chosen size, close-ups at the smallest model that holds them', () => {
  assert.equal(sizeFor(undefined, 960), 960);
  assert.equal(sizeFor(undefined, 640), 640);
  assert.equal(sizeFor(320, 960), 640);
  assert.equal(sizeFor(800, 640), 960);
  assert.equal(sizeFor(2000, 640), 640);
});

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); }, map };
}

test('detector choice: RF-DETR 640 by default, stored per browser, odd values made valid', () => {
  assert.deepEqual({ ...DEFAULT_CHOICE }, { model: 'rfdetr', size: 640 });
  assert.deepEqual({ ...CHOICES[0] }.model, 'rfdetr');
  const storage = memoryStorage();
  assert.deepEqual({ ...loadChoice(storage) }, { model: 'rfdetr', size: 640 });
  saveChoice({ model: 'rfdetr', size: 960 }, storage);
  assert.deepEqual(JSON.parse(storage.map.get(STORAGE_KEY)), { model: 'rfdetr', size: 960 });
  assert.deepEqual({ ...loadChoice(storage) }, { model: 'rfdetr', size: 960 });
  assert.deepEqual({ ...normalChoice({ model: 'dfine', size: 777 }) }, { model: 'dfine', size: 640 });
  assert.deepEqual({ ...normalChoice({ model: 'yolo', size: 640 }) }, { model: 'rfdetr', size: 640 });
  assert.deepEqual({ ...loadChoice(memoryStorage({ [STORAGE_KEY]: '{broken' })) }, { model: 'rfdetr', size: 640 });
  assert.deepEqual({ ...loadChoice(null) }, { model: 'rfdetr', size: 640 });
});

const tick = () => new Promise((r) => { setTimeout(r, 0); });

test('turns: with more slots several labs look at once (their pictures meet in one batch)', async () => {
  const turns = createTurns({ gapMs: 0, setTimer: (fn) => fn() });
  turns.setSlots(3);
  const order = [];
  const tickets = ['a', 'b', 'c', 'd'].map((name) => {
    const t = turns.request();
    t.granted.then(() => order.push(name));
    return t;
  });
  await tick();
  assert.deepEqual(order, ['a', 'b', 'c']);
  assert.equal(turns.holding(), 3);
  tickets[1].release();
  await tick();
  assert.deepEqual(order, ['a', 'b', 'c', 'd']);
  turns.setSlots(1); // back on WebGPU: nobody new until all but one have let go
  const e = turns.request();
  let eGot = false;
  e.granted.then(() => { eGot = true; });
  tickets[0].release();
  tickets[2].release();
  await tick();
  assert.equal(eGot, false);
  tickets[3].release();
  await tick();
  assert.equal(eGot, true);
});
