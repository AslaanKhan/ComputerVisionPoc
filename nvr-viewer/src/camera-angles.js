// Cameras of one recorder that look at the same place from another side ("other angles"): which ones
// belong together is chosen by people who manage the recorder, and shown under a recording.
export const MAX_ANGLE_PAIRS = 512;
const MAX_CAMERA_NO = 256;

/** @typedef {readonly [number, number]} AnglePair  two camera numbers, the smaller first */

const isCameraNo = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_CAMERA_NO;

/**
 * Pairs as they are kept: the smaller number first, each once, in order.
 * @param {unknown} raw @returns {{ value?: readonly AnglePair[], error?: string }}
 */
export function validateAngles(raw) {
  if (!Array.isArray(raw)) return { error: 'pairs must be a list of two camera numbers each.' };
  if (raw.length > MAX_ANGLE_PAIRS) return { error: `A recorder can have at most ${MAX_ANGLE_PAIRS} pairs of cameras.` };
  if (!raw.every((p) => Array.isArray(p) && p.length === 2 && p.every(isCameraNo) && p[0] !== p[1])) {
    return { error: `Each pair must be two different camera numbers (1 to ${MAX_CAMERA_NO}).` };
  }
  const once = new Map(raw.map(([a, b]) => [Math.min(a, b), Math.max(a, b)]).map((p) => [p.join('-'), Object.freeze(p)]));
  return { value: Object.freeze([...once.values()].sort((x, y) => x[0] - y[0] || x[1] - y[1])) };
}

/** What was kept, or nothing when it is damaged. @param {unknown} raw @returns {readonly AnglePair[]} */
export const storedAngles = (raw) => validateAngles(raw ?? []).value ?? Object.freeze([]);
