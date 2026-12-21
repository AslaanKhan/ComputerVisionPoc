// D-FINE, the lab's main object detector: getting a picture in and boxes out.
// D-FINE (2024, Apache-2.0) is a "detection transformer": it looks at a 640 × 640 picture and
// answers with a fixed set of 300 guesses, each a box and a score for every one of its kinds. Most
// guesses score near zero; the real things score high. Trained on Objects365, it knows 366 kinds,
// from people, chairs and monitors to fans, picture frames and flowers.
// These helpers are plain functions so they can be tested without a browser or a graphics card.

/** The picture size the model takes: any picture is stretched to this square. */
export const INPUT_SIZE = 640;

const NO_KIND = 'none'; // the model's kind 0 is a placeholder, never a real thing

/**
 * The model's input from RGBA pixels: three planes (red, then green, then blue), each 0..1.
 * @param {Uint8ClampedArray} rgba size × size pixels
 * @param {Float32Array} [out] reused between calls (a part of a batch's input, too)
 * @param {number} [size] the picture's side (the model takes other square sizes too: 320 is 2–3× faster)
 * @returns {Float32Array}
 */
export function toInput(rgba, out = new Float32Array(3 * INPUT_SIZE * INPUT_SIZE), size = INPUT_SIZE) {
  const n = size * size;
  for (let i = 0, p = 0; i < n; i += 1, p += 4) {
    out[i] = rgba[p] / 255;
    out[n + i] = rgba[p + 1] / 255;
    out[2 * n + i] = rgba[p + 2] / 255;
  }
  return out;
}

/** Kind names, in the model's order, lower-cased to match the rest of the lab ("Person" → "person"). */
export function kindNames(config) {
  const entries = Object.entries(config?.id2label ?? {}).map(([id, name]) => [Number(id), String(name).toLowerCase()]);
  const names = [];
  for (const [id, name] of entries) names[id] = name;
  return names;
}

const clamp01 = (v) => Math.min(1, Math.max(0, v));

/**
 * The model's guesses as detections: for each guess, its best kind; kept when that scores at least
 * `minScore`. Boxes come back as centre and size in 0..1 of the (stretched) input, which is also
 * 0..1 of the original picture.
 * @param {Float32Array} logits guesses × kinds, before the sigmoid
 * @param {Float32Array} boxes guesses × 4: centre x, centre y, width, height
 * @param {number} guesses
 * @param {number} kinds
 * @param {string[]} names
 * @param {number} minScore
 * @returns {Array<{ label: string, score: number, x: number, y: number, w: number, h: number }>}
 */
export function decode(logits, boxes, guesses, kinds, names, minScore) {
  const found = [];
  const minLogit = Math.log(minScore / (1 - minScore)); // compare before the sigmoid: cheaper
  for (let q = 0; q < guesses; q += 1) {
    let best = -Infinity;
    let kind = 0;
    for (let k = 0, o = q * kinds; k < kinds; k += 1) {
      const v = logits[o + k];
      if (v > best) { best = v; kind = k; }
    }
    const label = names[kind];
    if (best < minLogit || !label || label === NO_KIND) continue;
    found.push(detection(label, best, boxes, q));
  }
  return found;
}

/** One guess as a detection: its kind, score and box (centre and size → corner and size, in 0..1). */
function detection(label, logit, boxes, q) {
  const [cx, cy, w, h] = [boxes[q * 4], boxes[q * 4 + 1], boxes[q * 4 + 2], boxes[q * 4 + 3]];
  const x = clamp01(cx - w / 2);
  const y = clamp01(cy - h / 2);
  return {
    label, score: 1 / (1 + Math.exp(-logit)),
    x, y, w: clamp01(cx + w / 2) - x, h: clamp01(cy + h / 2) - y,
  };
}

/**
 * The same as decode() from the TensorRT service's compact answer, which already holds each guess's
 * best logit and its kind (the service's "outputs: compact": 60 times fewer bytes than all logits).
 * @param {Float32Array} bestLogits guesses
 * @param {Float32Array} bestKinds guesses (whole numbers, as float32)
 * @param {Float32Array} boxes guesses × 4
 */
export function decodeBest(bestLogits, bestKinds, boxes, guesses, names, minScore) {
  const found = [];
  const minLogit = Math.log(minScore / (1 - minScore));
  for (let q = 0; q < guesses; q += 1) {
    const label = names[bestKinds[q]];
    if (bestLogits[q] < minLogit || !label || label === NO_KIND) continue;
    found.push(detection(label, bestLogits[q], boxes, q));
  }
  return found;
}
