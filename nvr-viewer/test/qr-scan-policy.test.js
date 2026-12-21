import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_PHOTO_PIXELS, PHOTO_SIDE, photoPlan, retryDelay } from '../public/js/qr-scan-policy.js';

test('retryDelay backs off after reader errors, then gives up', () => {
  // Act
  const delays = [1, 2, 3, 4].map(retryDelay);

  // Assert
  assert.deepEqual(delays.slice(0, 3), [...delays.slice(0, 3)].sort((a, b) => a - b), 'longer each time');
  assert.ok(delays[0] > 0);
  assert.equal(delays[3], null, 'stops after three retries');
  assert.equal(retryDelay(0), null);
});

test('photoPlan reads a normal phone photo shrunk to a sensible width', () => {
  const plan = photoPlan({ width: 4032, height: 3024 });
  assert.equal(plan.ok, true);
  assert.equal(plan.resizeWidth, PHOTO_SIDE);
});

test('photoPlan reads a small picture as it is', () => {
  assert.deepEqual(photoPlan({ width: 800, height: 600 }), { ok: true, resizeWidth: undefined });
});

test('photoPlan shrinks a tall photo by its height too (the longer side is capped)', () => {
  const plan = photoPlan({ width: 1500, height: 6000 });
  assert.equal(plan.ok, true);
  assert.ok(plan.resizeWidth * (6000 / 1500) <= PHOTO_SIDE + 1);
});

test('photoPlan refuses absurd or unreadable sizes with a plain message', () => {
  for (const size of [{ width: 0, height: 10 }, { width: NaN, height: 5 }, { width: 30000, height: 30000 }, { width: 100000, height: 10 }]) {
    const plan = photoPlan(size);
    assert.equal(plan.ok, false, JSON.stringify(size));
    assert.match(plan.message, /photo/i);
  }
  assert.ok(MAX_PHOTO_PIXELS >= 50e6, 'a 50-megapixel phone photo is still fine');
  assert.equal(photoPlan({ width: 8160, height: 6120 }).ok, true);
});
