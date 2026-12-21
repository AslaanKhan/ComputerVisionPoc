// How sharp a picture of a person is, cheaply enough to ask on every video frame. The person is cut
// from the full-size video and shrunk to a small grey picture (about 64–96 px tall for the head and
// shoulders), and the variance of its Laplacian is taken: how much fine detail (crisp edges) it has.
// Dividing by the picture's own variance (its contrast) makes the score the same for a bright and a
// dim copy of one picture, so frames of one person can be compared while the light, the camera's
// exposure or the person's size changes a little. Motion blur and focus blur smear the edges out, so
// the fine detail drops much faster than the contrast does: blurred frames score low. (Tenengrad, the
// Sobel gradient, was tried too: a one-pixel blur lowered it only 1.4×, the Laplacian 7×.)

const SCALE = 100; // scores of about 20–300 read more easily than 0.2–3
const FLAT = 4; // a picture with less variance than this (grey levels²) is flat: no edges to judge, score 0
const LUMA = [0.299, 0.587, 0.114];

/**
 * The grey levels of rows `top`..`bottom` (shares of the height) of an RGBA picture.
 * @returns {{ grey: Float32Array, width: number, height: number }}
 */
export function greyRows(rgba, width, height, { top = 0, bottom = 1 } = {}) {
  const y0 = Math.max(0, Math.floor(top * height));
  const y1 = Math.min(height, Math.max(y0 + 1, Math.ceil(bottom * height)));
  const rows = y1 - y0;
  const grey = new Float32Array(width * rows);
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = ((y + y0) * width + x) * 4;
      grey[y * width + x] = LUMA[0] * rgba[p] + LUMA[1] * rgba[p + 1] + LUMA[2] * rgba[p + 2];
    }
  }
  return { grey, width, height: rows };
}

/** The mean squared Sobel gradient over the inner pixels (0 for pictures smaller than 3 × 3). */
export function tenengrad(grey, width, height) {
  if (width < 3 || height < 3) return 0;
  let sum = 0;
  for (let y = 1; y < height - 1; y += 1) {
    const up = (y - 1) * width;
    const mid = y * width;
    const down = (y + 1) * width;
    for (let x = 1; x < width - 1; x += 1) {
      const gx = grey[up + x + 1] + 2 * grey[mid + x + 1] + grey[down + x + 1]
        - grey[up + x - 1] - 2 * grey[mid + x - 1] - grey[down + x - 1];
      const gy = grey[down + x - 1] + 2 * grey[down + x] + grey[down + x + 1]
        - grey[up + x - 1] - 2 * grey[up + x] - grey[up + x + 1];
      sum += gx * gx + gy * gy;
    }
  }
  return sum / ((width - 2) * (height - 2));
}

/** The variance of the 4-neighbour Laplacian over the inner pixels (0 for pictures smaller than 3 × 3). */
export function laplacianVariance(grey, width, height) {
  if (width < 3 || height < 3) return 0;
  let sum = 0;
  let sumSq = 0;
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1, i = y * width + 1; x < width - 1; x += 1, i += 1) {
      const v = grey[i - width] + grey[i + width] + grey[i - 1] + grey[i + 1] - 4 * grey[i];
      sum += v; sumSq += v * v;
    }
  }
  const n = (width - 2) * (height - 2);
  return Math.max(0, sumSq / n - (sum / n) ** 2);
}

function variance(grey) {
  let sum = 0;
  let sumSq = 0;
  for (const v of grey) { sum += v; sumSq += v * v; }
  const mean = sum / grey.length;
  return Math.max(0, sumSq / grey.length - mean * mean);
}

/**
 * The sharpness of (part of) an RGBA picture: Laplacian variance over variance (× 100), 0 for a flat
 * picture. The same picture blurred scores clearly less; a brighter or dimmer copy scores the same.
 * @param {Uint8ClampedArray | Uint8Array} rgba
 * @param {{ top?: number, bottom?: number }} [part] the rows to judge, as shares of the height
 *   (e.g. the top half of a person: head and shoulders)
 */
export function sharpnessScore(rgba, width, height, part = {}) {
  const { grey, width: w, height: h } = greyRows(rgba, width, height, part);
  const v = variance(grey);
  if (v < FLAT) return 0;
  return (SCALE * laplacianVariance(grey, w, h)) / v;
}
