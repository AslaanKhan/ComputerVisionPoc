import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evenOutLight, tileGrid } from '../public/js/lab/contrast.js';

/** An RGBA picture from a brightness function (grey unless `colour` is given). */
function picture(width, height, value, colour = [1, 1, 1]) {
  const px = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      const v = value(x, y);
      px[p] = v * colour[0]; px[p + 1] = v * colour[1]; px[p + 2] = v * colour[2]; px[p + 3] = 255;
    }
  }
  return px;
}
const spread = (px) => {
  let lo = 255; let hi = 0;
  for (let p = 0; p < px.length; p += 4) { lo = Math.min(lo, px[p]); hi = Math.max(hi, px[p]); }
  return hi - lo;
};

test('a dim, flat-looking picture gets its detail stretched over a wider range', () => {
  const dim = picture(160, 160, (x, y) => 40 + ((x + y) % 20));
  const out = evenOutLight(dim, 160, 160, new Uint8ClampedArray(dim.length));
  assert.ok(spread(out) > spread(dim) * 2, `spread ${spread(dim)} -> ${spread(out)}`);
  const strong = evenOutLight(dim, 160, 160, new Uint8ClampedArray(dim.length), { clipLimit: 4 });
  assert.ok(spread(strong) > spread(out), 'a higher contrast limit stretches more');
});

test('a dark half and a bright half both keep their own detail', () => {
  const pic = picture(160, 80, (x, y) => (x < 80 ? 20 : 200) + ((x * 7 + y * 3) % 10));
  const out = evenOutLight(pic, 160, 80, new Uint8ClampedArray(pic.length));
  const half = (px, from, to) => {
    let lo = 255; let hi = 0;
    for (let y = 10; y < 70; y += 1) for (let x = from; x < to; x += 1) { const v = px[(y * 160 + x) * 4]; lo = Math.min(lo, v); hi = Math.max(hi, v); }
    return hi - lo;
  };
  assert.ok(half(out, 5, 30) > half(pic, 5, 30) * 2, 'dark side stretched');
  assert.ok(half(out, 130, 155) > half(pic, 130, 155) * 2, 'bright side stretched');
});

test('a plain area stays plain: the contrast limit does not turn it into texture', () => {
  const plain = picture(160, 160, () => 100);
  const out = evenOutLight(plain, 160, 160, new Uint8ClampedArray(plain.length));
  assert.equal(spread(out), 0);
});

test('colours keep their balance, and the picture can be changed in place', () => {
  const pic = picture(80, 80, (x) => 30 + (x % 40), [1, 0.5, 0.25]);
  evenOutLight(pic, 80, 80, pic);
  for (let p = 0; p < pic.length; p += 4 * 97) {
    if (pic[p] < 40 || pic[p] > 250) continue;
    assert.ok(Math.abs(pic[p + 1] / pic[p] - 0.5) < 0.05 && Math.abs(pic[p + 2] / pic[p] - 0.25) < 0.05);
    assert.equal(pic[p + 3], 255);
  }
  assert.deepEqual(tileGrid(100, 40), { tilesX: 2, tilesY: 2 });
});
