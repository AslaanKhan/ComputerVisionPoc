// Optical flow by block matching: the way an optical mouse measures how far it moved.
// Take a patch of the previous frame, try every small shift of it over the current frame, and keep
// the shift where the two look most alike (smallest sum of absolute differences). That shift is the
// patch's movement. A mouse does it for its whole tiny picture, thousands of times a second; here it
// is done per block, only where something moves, so each moving thing gets its own arrow.
// Like a mouse on glass, a flat patch with no texture has no answer: those blocks are skipped.

/** Below this brightness spread a block is too flat to match reliably. */
const MIN_TEXTURE = 6;

/**
 * Best shift of one block between two frames.
 * @param {Uint8Array} previous @param {Uint8Array} current @param {number} width @param {number} height
 * @param {number} bx @param {number} by top-left of the block @param {number} size block side
 * @param {number} search largest shift tried, in pixels @param {number} [step] sample every step-th pixel
 * @returns {{ dx: number, dy: number, cost: number, still: number }|null} null for a flat block
 *   cost: mean difference at the best shift; still: mean difference with no shift.
 */
export function blockShift(previous, current, width, height, bx, by, size, search, step = 1) {
  if (texture(previous, width, bx, by, size, step) < MIN_TEXTURE) return null;
  const still = blockCost(previous, current, width, bx, by, size, 0, 0, step, Infinity);
  let best = { dx: 0, dy: 0, cost: still };
  for (let dy = -search; dy <= search; dy += 1) {
    if (by + dy < 0 || by + dy + size > height) continue;
    for (let dx = -search; dx <= search; dx += 1) {
      if ((dx === 0 && dy === 0) || bx + dx < 0 || bx + dx + size > width) continue;
      const cost = blockCost(previous, current, width, bx, by, size, dx, dy, step, best.cost);
      // A shift must be clearly better than no movement, or noise would draw arrows everywhere.
      if (cost < best.cost && cost < still * 0.8) best = { dx, dy, cost };
    }
  }
  return { ...best, still };
}

function blockCost(previous, current, width, bx, by, size, dx, dy, step, limit) {
  let sum = 0;
  let n = 0;
  for (let y = 0; y < size; y += step) {
    const a = (by + y) * width + bx;
    const b = (by + y + dy) * width + bx + dx;
    for (let x = 0; x < size; x += step) {
      const d = previous[a + x] - current[b + x];
      sum += d < 0 ? -d : d;
      n += 1;
    }
    if (sum / n > limit * 1.5) return Infinity; // already worse than the best: stop early
  }
  return sum / n;
}

function texture(frame, width, bx, by, size, step) {
  let min = 255;
  let max = 0;
  for (let y = 0; y < size; y += step) {
    const row = (by + y) * width + bx;
    for (let x = 0; x < size; x += step) {
      const v = frame[row + x];
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  return max - min;
}

/**
 * Flow arrows for the blocks where something moves.
 * @param {Uint8Array} previous @param {Uint8Array} current @param {number} width @param {number} height
 * @param {{ size?: number, search?: number, step?: number, mask?: Uint8Array|null, minMoving?: number }} [options]
 *   mask: only blocks with at least minMoving (share of pixels) on in it are measured.
 * @returns {Array<{ x: number, y: number, dx: number, dy: number }>} x/y: block centre
 */
export function blockFlow(previous, current, width, height, {
  size = 16, search = 6, step = 2, mask = null, minMoving = 0.08,
} = {}) {
  const vectors = [];
  // Blocks keep `search` pixels from the edges: a block at the edge cannot look past it, and would
  // match some look-alike pattern inside the frame instead of the real movement.
  for (let by = search; by + size + search <= height; by += size) {
    for (let bx = search; bx + size + search <= width; bx += size) {
      if (mask && share(mask, width, bx, by, size) < minMoving) continue;
      const shift = blockShift(previous, current, width, height, bx, by, size, search, step);
      if (shift && (shift.dx || shift.dy)) vectors.push({ x: bx + size / 2, y: by + size / 2, dx: shift.dx, dy: shift.dy });
    }
  }
  return vectors;
}

function share(mask, width, bx, by, size) {
  let on = 0;
  for (let y = 0; y < size; y += 2) {
    const row = (by + y) * width + bx;
    for (let x = 0; x < size; x += 2) if (mask[row + x]) on += 1;
  }
  return on / ((size / 2) * (size / 2));
}

/**
 * Exactly what a mouse reports: how far the whole picture moved. For a fixed camera this stays at
 * zero unless the camera shakes or is turned. Measured on the middle of the frame.
 * @returns {{ dx: number, dy: number }}
 */
export function wholeShift(previous, current, width, height, search = 6) {
  const size = Math.min(64, width - 2 * search, height - 2 * search);
  if (size < 8) return { dx: 0, dy: 0 };
  const bx = Math.floor((width - size) / 2);
  const by = Math.floor((height - size) / 2);
  const shift = blockShift(previous, current, width, height, bx, by, size, search, 2);
  return shift ? { dx: shift.dx, dy: shift.dy } : { dx: 0, dy: 0 };
}
