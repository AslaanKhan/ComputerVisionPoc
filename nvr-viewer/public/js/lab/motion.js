// The first Motion lab steps, as plain functions on grey frames (see frames.js):
// frame differencing, background subtraction, cleaning the result, and regions of interest.
// Outputs are written into buffers the caller owns, so nothing is allocated per frame.

/** A mask pixel that is "on". */
export const ON = 255;

/**
 * Frame differencing: marks every pixel whose brightness changed by more than `threshold` since the
 * previous frame. Cheap, but only sees edges of things that move; something standing still vanishes.
 * @param {Uint8Array} previous @param {Uint8Array} current @param {Uint8Array} out @param {number} threshold
 * @returns {number} how many pixels changed
 */
export function frameDifference(previous, current, out, threshold) {
  let changed = 0;
  for (let i = 0; i < current.length; i += 1) {
    const a = current[i];
    const b = previous[i];
    const on = (a > b ? a - b : b - a) > threshold;
    out[i] = on ? ON : 0;
    if (on) changed += 1;
  }
  return changed;
}

/** @param {number} size pixels per frame */
export function createBackground(size) {
  return { mean: new Float32Array(size), ready: false };
}

/** How much slower a pixel that shows something in front of the background is learned. */
const FOREGROUND_LEARNING = 0.1;

/**
 * Teaches the background model what the empty scene looks like (a running average). Pixels that are
 * currently foreground learn 10 times slower, so a person who stops walking fades into the background
 * over a while instead of at once. The first frame is taken as it is.
 * @param {{ mean: Float32Array, ready: boolean }} background
 * @param {Uint8Array} current @param {number} rate 0..1 per frame @param {Uint8Array} [foreground]
 */
export function learnBackground(background, current, rate, foreground) {
  const { mean } = background;
  if (!background.ready) {
    for (let i = 0; i < current.length; i += 1) mean[i] = current[i];
    background.ready = true;
    return;
  }
  const slow = rate * FOREGROUND_LEARNING;
  for (let i = 0; i < current.length; i += 1) {
    const r = foreground && foreground[i] ? slow : rate;
    mean[i] += (current[i] - mean[i]) * r;
  }
}

/**
 * Background subtraction: marks pixels that differ from the learned empty scene. Unlike frame
 * differencing it keeps showing a whole person, even one standing still.
 * @returns {number} how many pixels are foreground
 */
export function subtractBackground(background, current, out, threshold) {
  if (!background.ready) { out.fill(0); return 0; }
  const { mean } = background;
  let count = 0;
  for (let i = 0; i < current.length; i += 1) {
    const d = current[i] - mean[i];
    const on = d > threshold || -d > threshold;
    out[i] = on ? ON : 0;
    if (on) count += 1;
  }
  return count;
}

/**
 * Cleans a mask: a pixel stays on when most of its 3x3 neighbourhood is on (drops speckle from
 * noise and compression), then on pixels grow by one (closes small gaps). Borders end up off.
 * @param {Uint8Array} mask @param {number} width @param {number} height
 * @param {Uint8Array} scratch @param {Uint8Array} out  same size as mask
 */
export function cleanMask(mask, width, height, scratch, out) {
  scratch.fill(0);
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      let on = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        const row = (y + dy) * width + x;
        if (mask[row - 1]) on += 1;
        if (mask[row]) on += 1;
        if (mask[row + 1]) on += 1;
      }
      scratch[y * width + x] = on >= 5 ? ON : 0;
    }
  }
  out.fill(0);
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const i = y * width + x;
      if (scratch[i] || scratch[i - 1] || scratch[i + 1] || scratch[i - width] || scratch[i + width]) out[i] = ON;
    }
  }
}

/**
 * Regions of interest: groups touching "on" pixels into boxes (connected components), drops tiny
 * ones, and joins boxes that overlap or nearly touch (a person often splits into a few parts).
 * @param {Uint8Array} mask @param {number} width @param {number} height
 * @param {{ labels: Int32Array, stack: Int32Array }} work  reusable buffers, length width*height
 * @param {{ minArea?: number, gap?: number }} [options] minArea in pixels, gap in pixels
 * @returns {Array<{ x: number, y: number, w: number, h: number, area: number }>}
 */
export function findRegions(mask, width, height, work, { minArea = 30, gap = 4 } = {}) {
  const { labels, stack } = work;
  labels.fill(0);
  const boxes = [];
  let label = 0;
  for (let start = 0; start < mask.length; start += 1) {
    if (!mask[start] || labels[start]) continue;
    label += 1;
    const box = floodFill(mask, width, height, labels, stack, start, label);
    if (box.area >= minArea) boxes.push(box);
  }
  return mergeBoxes(boxes, gap);
}

function floodFill(mask, width, height, labels, stack, start, label) {
  let top = 0;
  stack[top++] = start;
  labels[start] = label;
  let minX = width; let minY = height; let maxX = -1; let maxY = -1; let area = 0;
  while (top > 0) {
    const i = stack[--top];
    const x = i % width;
    const y = (i - x) / width;
    area += 1;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (x > 0 && mask[i - 1] && !labels[i - 1]) { labels[i - 1] = label; stack[top++] = i - 1; }
    if (x < width - 1 && mask[i + 1] && !labels[i + 1]) { labels[i + 1] = label; stack[top++] = i + 1; }
    if (y > 0 && mask[i - width] && !labels[i - width]) { labels[i - width] = label; stack[top++] = i - width; }
    if (y < height - 1 && mask[i + width] && !labels[i + width]) { labels[i + width] = label; stack[top++] = i + width; }
  }
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1, area };
}

const near = (a, b, gap) => a.x - gap <= b.x + b.w && b.x - gap <= a.x + a.w
  && a.y - gap <= b.y + b.h && b.y - gap <= a.y + a.h;

const union = (a, b) => {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y, area: a.area + b.area,
  };
};

/** Joins boxes that overlap or are within `gap` pixels, until none do. */
export function mergeBoxes(boxes, gap) {
  let list = boxes;
  let merged = true;
  while (merged) {
    merged = false;
    const next = [];
    for (const box of list) {
      const hit = next.findIndex((other) => near(box, other, gap));
      if (hit === -1) next.push(box);
      else { next[hit] = union(next[hit], box); merged = true; }
    }
    list = next;
  }
  return list.sort((a, b) => b.area - a.area);
}
