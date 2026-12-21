// A clean picture of the room for the room inventory: the average of the last several frames, the way
// night-seeing eyes collect light over time. Averaging removes the grain of a dim or infrared picture.
// Pixels where something is moving are left out, so a person walking past does not leave a ghost.
// Each pixel keeps its own count: a pixel first seen with something moving over it holds that only as
// a stand-in, replaced in full by the first clear look. Someone who stays put joins the picture once
// the motion steps have learned them into the background (about a minute).

/**
 * @param {number} width
 * @param {number} height
 * @param {{ frames?: number }} [options] how many recent frames the average mostly covers
 */
export function createStillPicture(width, height, { frames = 8 } = {}) {
  const mean = new Float32Array(width * height * 3);
  const seen = new Uint8Array(width * height); // clear looks per pixel, up to `frames`
  let count = 0;
  let colsOf = null; // for each column, its column in the moving-mask
  let maskWidth = 0;

  function maskColumns(mw) {
    if (maskWidth === mw && colsOf) return colsOf;
    maskWidth = mw;
    colsOf = Int32Array.from({ length: width }, (_, x) => Math.min(mw - 1, Math.floor((x * mw) / width)));
    return colsOf;
  }

  /**
   * Adds a frame.
   * @param {Uint8ClampedArray} rgba width × height pixels
   * @param {{ data: Uint8Array, width: number, height: number } | null} [moving] where things move
   *   (any size; non-zero is moving)
   */
  function add(rgba, moving = null) {
    const cols = moving ? maskColumns(moving.width) : null;
    for (let y = 0; y < height; y += 1) {
      const maskRow = moving ? Math.min(moving.height - 1, Math.floor((y * moving.height) / height)) * moving.width : 0;
      for (let x = 0; x < width; x += 1) {
        const i = y * width + x;
        const isMoving = moving && moving.data[maskRow + cols[x]];
        if (isMoving && seen[i]) continue;
        // A moving pixel never seen clear is only held as a stand-in (rate 1, not counted).
        const rate = isMoving ? 1 : 1 / Math.min(seen[i] + 1, frames);
        if (!isMoving && seen[i] < frames) seen[i] += 1;
        const p = i * 4;
        const m = i * 3;
        mean[m] += (rgba[p] - mean[m]) * rate;
        mean[m + 1] += (rgba[p + 1] - mean[m + 1]) * rate;
        mean[m + 2] += (rgba[p + 2] - mean[m + 2]) * rate;
      }
    }
    count += 1;
  }

  /** The averaged picture as RGBA pixels, written into `out`. */
  function toRGBA(out = new Uint8ClampedArray(width * height * 4)) {
    for (let i = 0, p = 0, m = 0; i < width * height; i += 1, p += 4, m += 3) {
      out[p] = mean[m]; out[p + 1] = mean[m + 1]; out[p + 2] = mean[m + 2]; out[p + 3] = 255;
    }
    return out;
  }

  return Object.freeze({
    width,
    height,
    add,
    toRGBA,
    frames: () => count,
    reset: () => { count = 0; mean.fill(0); seen.fill(0); },
  });
}
