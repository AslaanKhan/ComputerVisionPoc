import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { QUIET_MODULES, qrPathData } from '../public/js/qr-draw.js';

/** The vendored jsQR (a UMD bundle) loaded as CommonJS, so tests can read what qr-draw drew. */
function loadJsQr() {
  const source = readFileSync(new URL('../public/vendor/jsqr/jsQR.js', import.meta.url), 'utf8');
  const module = { exports: {} };
  new Function('module', 'exports', source)(module, module.exports);
  return module.exports.default ?? module.exports;
}

/** Paints qrPathData's dark squares into an RGBA picture, `scale` pixels per module. */
function rasterize({ size, cells }, scale = 4) {
  const side = size * scale;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  cells.forEach(([row, col]) => {
    for (let y = 0; y < scale; y += 1) {
      for (let x = 0; x < scale; x += 1) {
        const at = (((row * scale) + y) * side + (col * scale) + x) * 4;
        data[at] = 0; data[at + 1] = 0; data[at + 2] = 0;
      }
    }
  });
  return { data, width: side, height: side };
}

test('qrPathData draws a code that a QR reader reads back as the same link', () => {
  // Arrange
  const jsQR = loadJsQr();
  const link = 'https://test8.logimeter.com/nvr/#/live?nvr=ab12cd34&cam=3';

  // Act
  const drawn = qrPathData(link);
  const { data, width, height } = rasterize(drawn);
  const read = jsQR(data, width, height);

  // Assert
  assert.ok(read, 'the code is readable');
  assert.equal(read.data, link);
});

test('qrPathData keeps a quiet border and gives one SVG path for the dark modules', () => {
  const drawn = qrPathData('http://192.168.1.5:8795/#/live?view=front-door');
  assert.ok(drawn.size >= 21 + QUIET_MODULES * 2);
  assert.match(drawn.d, /^(M\d+ \d+h1v1h-1z)+$/);
  drawn.cells.forEach(([r, c]) => {
    assert.ok(r >= QUIET_MODULES && c >= QUIET_MODULES && r < drawn.size - QUIET_MODULES && c < drawn.size - QUIET_MODULES);
  });
});

test('qrPathData refuses empty or over-long text instead of drawing nonsense', () => {
  assert.throws(() => qrPathData(''), /link/i);
  assert.throws(() => qrPathData('x'.repeat(2000)), /too long/i);
});

test('the vendored jsQR reads a typical Hikvision label code with line breaks intact', () => {
  // Round trip: the scanner must hand the text over unchanged, CR LF included, for qr-parse.js.
  const jsQR = loadJsQr();
  const text = 'www.hik-connect.com\r\nJ13218363\r\nABCDEF\r\nDS-7608NI-K2';
  const read = jsQR(...Object.values(rasterize(qrPathData(text))));
  assert.equal(read?.data, text);
});
