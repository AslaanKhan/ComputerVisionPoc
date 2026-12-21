import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dominantColors, MAX_JSON, outfitOf, rgbToLab } from '../public/js/lab/clothing.js';
import { pictureQuality } from '../public/js/lab/core-sightings.js';

/** A person picture: rows coloured by `colorAt(y, x)`. */
function picture(width, height, colorAt) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) rgba.set([...colorAt(y / height, x / width), 255], (y * width + x) * 4);
  }
  return rgba;
}

test('rgbToLab gives the usual reference values', () => {
  const [L0] = rgbToLab(0, 0, 0);
  const [L1, a1, b1] = rgbToLab(255, 255, 255);
  assert.ok(Math.abs(L0) < 1e-6);
  assert.ok(Math.abs(L1 - 100) < 0.1 && Math.abs(a1) < 0.1 && Math.abs(b1) < 0.1);
  assert.ok(rgbToLab(255, 0, 0)[1] > 60, 'red has a strong positive a');
});

test('the outfit lists each body part\'s colours with their shares', () => {
  // Blue shirt with a white stripe, black trousers, white shoes.
  const rgba = picture(20, 100, (y, x) => {
    if (y < 0.5) return x > 0.45 && x < 0.55 ? [250, 250, 250] : [30, 60, 200];
    if (y < 0.9) return [15, 15, 15];
    return [240, 240, 240];
  });
  const outfit = outfitOf(rgba, 20, 100, { withShoes: true });
  assert.equal(outfit.upper[0].share >= 0.75, true);
  assert.deepEqual(outfit.upper[0].rgb, [30, 60, 200]);
  assert.deepEqual(outfit.upper[1].rgb, [250, 250, 250]);
  assert.deepEqual(outfit.lower.map((c) => c.rgb), [[15, 15, 15]]);
  assert.deepEqual(outfit.shoes.map((c) => c.rgb), [[240, 240, 240]]);
  assert.equal('shoes' in outfitOf(rgba, 20, 100), false, 'no shoes when the feet are not in view');
});

test('a shirt partly in shade stays one colour (lightness is binned coarsely)', () => {
  const rgba = picture(20, 100, (y, x) => (x < 0.5 ? [40, 70, 190] : [32, 58, 165]));
  const colors = dominantColors(rgba, 20, 100, [0, 1]);
  assert.equal(colors.length, 1);
  assert.equal(colors[0].share, 1);
});

test('a busy pattern keeps at most five colours and the JSON stays under 1 KB', () => {
  const rgba = picture(40, 200, (y, x) => [Math.round(x * 255), Math.round(y * 255), Math.round(((x + y) % 1) * 255)]);
  const outfit = outfitOf(rgba, 40, 200, { withShoes: true });
  for (const part of ['upper', 'lower', 'shoes']) assert.ok(outfit[part].length <= 5);
  assert.ok(JSON.stringify(outfit).length <= MAX_JSON);
});

test('the best full-body picture is the tallest and sharpest, not cut by the frame', () => {
  assert.ok(pictureQuality(300, 100, false) > pictureQuality(200, 100, false));
  assert.ok(pictureQuality(300, 100, false) > pictureQuality(300, 25, false));
  assert.ok(pictureQuality(300, 100, false) > pictureQuality(300, 100, true));
});
