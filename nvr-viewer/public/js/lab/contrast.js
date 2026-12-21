// Retina-style contrast: evens out light before identification, the way the eye adapts each patch of
// the retina to its own brightness, so a dim corner and a lit doorway both show their detail.
// The engineering name is CLAHE (contrast-limited adaptive histogram equalisation):
// 1. split the picture into tiles of about TILE_PX;
// 2. in each tile, stretch brightness so its darkest-to-brightest spread uses the full range
//    (histogram equalisation), but limit how much any one brightness can be stretched, so flat
//    areas such as a plain wall do not turn their noise into texture (the "contrast limit");
// 3. blend each pixel's result from the four nearest tiles, so no tile edges show.
// Colour is kept: each pixel's red, green and blue are scaled by the same factor as its brightness.

const TILE_PX = 80;
const LEVELS = 256;
// At most 1.5 times the share an even spread would give one level. Measured on the office cameras:
// 1.5 found more chairs and tables with no new mistakes; 4 and 8 began adding false "bird" and "boat".
export const CLIP_LIMIT = 1.5;

/** Tile counts for a picture: about TILE_PX square, at least 2 each way. */
export function tileGrid(width, height, tilePx = TILE_PX) {
  return { tilesX: Math.max(2, Math.round(width / tilePx)), tilesY: Math.max(2, Math.round(height / tilePx)) };
}

/** Brightness (0..255) of each pixel of an RGBA picture. */
function brightness(rgba, count) {
  const out = new Uint8Array(count);
  for (let i = 0, p = 0; i < count; i += 1, p += 4) out[i] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
  return out;
}

/** One tile's brightness mapping: a clipped histogram, its overflow spread evenly, then its running total. */
function tileMapping(luma, width, x0, y0, x1, y1, clipLimit) {
  const hist = new Uint32Array(LEVELS);
  for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) hist[luma[y * width + x]] += 1;
  const pixels = (x1 - x0) * (y1 - y0);
  const limit = Math.max(1, Math.floor((clipLimit * pixels) / LEVELS));
  let excess = 0;
  for (let v = 0; v < LEVELS; v += 1) if (hist[v] > limit) { excess += hist[v] - limit; hist[v] = limit; }
  const share = excess / LEVELS;
  const map = new Uint8Array(LEVELS);
  let total = 0;
  for (let v = 0; v < LEVELS; v += 1) {
    total += hist[v] + share;
    map[v] = Math.min(255, Math.round((total * 255) / pixels));
  }
  return map;
}

function mappings(luma, width, height, tilesX, tilesY, clipLimit) {
  const maps = [];
  for (let ty = 0; ty < tilesY; ty += 1) {
    for (let tx = 0; tx < tilesX; tx += 1) {
      const x0 = Math.floor((tx * width) / tilesX);
      const y0 = Math.floor((ty * height) / tilesY);
      maps.push(tileMapping(luma, width, x0, y0, Math.floor(((tx + 1) * width) / tilesX), Math.floor(((ty + 1) * height) / tilesY), clipLimit));
    }
  }
  return maps;
}

/** Where a pixel lies between tile centres along one axis: the two tiles and the blend between them. */
function between(pos, size, tiles) {
  const g = ((pos + 0.5) * tiles) / size - 0.5;
  const a = Math.min(tiles - 1, Math.max(0, Math.floor(g)));
  const b = Math.min(tiles - 1, a + 1);
  return { a, b, f: Math.min(1, Math.max(0, g - a)) };
}

/**
 * Evens out the light of an RGBA picture, writing the result into `out` (may be the same array).
 * @param {Uint8ClampedArray} rgba
 * @param {number} width
 * @param {number} height
 * @param {Uint8ClampedArray} out
 * @param {{ clipLimit?: number, tilePx?: number }} [options]
 */
export function evenOutLight(rgba, width, height, out, { clipLimit = CLIP_LIMIT, tilePx = TILE_PX } = {}) {
  const count = width * height;
  const luma = brightness(rgba, count);
  const { tilesX, tilesY } = tileGrid(width, height, tilePx);
  const maps = mappings(luma, width, height, tilesX, tilesY, clipLimit);
  const cols = Array.from({ length: width }, (_, x) => between(x, width, tilesX));
  for (let y = 0; y < height; y += 1) {
    const row = between(y, height, tilesY);
    for (let x = 0; x < width; x += 1) {
      const col = cols[x];
      const i = y * width + x;
      const v = luma[i];
      const top = maps[row.a * tilesX + col.a][v] * (1 - col.f) + maps[row.a * tilesX + col.b][v] * col.f;
      const bottom = maps[row.b * tilesX + col.a][v] * (1 - col.f) + maps[row.b * tilesX + col.b][v] * col.f;
      const target = top * (1 - row.f) + bottom * row.f;
      const p = i * 4;
      if (v === 0) {
        out[p] = target; out[p + 1] = target; out[p + 2] = target;
      } else {
        const k = target / v;
        out[p] = rgba[p] * k; out[p + 1] = rgba[p + 1] * k; out[p + 2] = rgba[p + 2] * k;
      }
      out[p + 3] = rgba[p + 3];
    }
  }
  return out;
}
