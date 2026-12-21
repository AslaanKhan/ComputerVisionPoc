import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decode, INPUT_SIZE, kindNames, toInput } from '../public/js/lab/dfine.js';
import { onlyExpected } from '../public/js/lab/objects.js';

const logit = (p) => Math.log(p / (1 - p));
const near = (a, b) => Math.abs(a - b) < 1e-6;

test('toInput splits pixels into red, green and blue planes of 0..1', () => {
  const n = INPUT_SIZE * INPUT_SIZE;
  const rgba = new Uint8ClampedArray(n * 4);
  rgba.set([255, 51, 0, 255], 0); // first pixel
  rgba.set([0, 0, 255, 255], (n - 1) * 4); // last pixel
  const input = toInput(rgba);
  assert.equal(input.length, 3 * n);
  assert.ok(near(input[0], 1) && near(input[n], 0.2) && near(input[2 * n], 0));
  assert.ok(near(input[3 * n - 1], 1));
});

test('kindNames follows the model order and lower-cases names', () => {
  const names = kindNames({ id2label: { 1: 'Person', 0: 'None', 2: 'Picture/Frame' } });
  assert.deepEqual(names, ['none', 'person', 'picture/frame']);
  assert.deepEqual(kindNames(null), []);
});

test('decode keeps each guess’s best kind above the score, as boxes in 0..1', () => {
  const names = ['none', 'person', 'fan'];
  const logits = new Float32Array([
    -9, logit(0.8), -9, // guess 0: person 80%
    -9, -9, logit(0.1), // guess 1: fan 10% — too weak
    logit(0.9), -9, -9, // guess 2: the placeholder kind — never kept
    -9, -9, logit(0.4), // guess 3: fan 40%, box running off the right edge
  ]);
  const boxes = new Float32Array([0.5, 0.5, 0.2, 0.4, 0.1, 0.1, 0.1, 0.1, 0.5, 0.5, 1, 1, 0.95, 0.2, 0.2, 0.2]);
  const found = decode(logits, boxes, 4, 3, names, 0.2);
  assert.deepEqual(found.map((d) => d.label), ['person', 'fan']);
  const [person, fan] = found;
  assert.ok(near(person.score, 0.8) && near(person.x, 0.4) && near(person.y, 0.3) && near(person.w, 0.2) && near(person.h, 0.4));
  assert.ok(near(fan.x, 0.85) && near(fan.x + fan.w, 1), 'clipped to the picture');
});

test('the indoor filter hides unlikely kinds from either detector and keeps office things', () => {
  const kinds = ['person', 'picture/frame', 'fan', 'flower', 'monitor/tv', 'chair', 'train', 'cat', 'donut', 'toothbrush', 'wild bird'];
  const kept = onlyExpected(kinds.map((label) => ({ label, score: 0.5, x: 0, y: 0, w: 0.1, h: 0.1 })));
  assert.deepEqual(kept.map((d) => d.label), ['person', 'picture/frame', 'fan', 'flower', 'monitor/tv', 'chair']);
});
