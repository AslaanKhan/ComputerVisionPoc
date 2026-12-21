// The pictures the Motion lab works on: small grey frames kept in two fixed buffers that swap roles
// every frame ("current" becomes "previous"). This is double buffering, the trick an optical mouse
// sensor uses too: the same two pieces of memory are reused forever, so analysing video creates no
// garbage for the browser to clean up. The buffers are mutated on purpose: that is the technique.

/**
 * @param {number} width @param {number} height
 * @returns {{ width: number, height: number, current: Uint8Array, previous: Uint8Array,
 *   count: number, swaps: number, swap: () => void, bytes: number }}
 *   count: frames grabbed so far (the previous frame is valid once count >= 2).
 */
export function createFrameBuffers(width, height) {
  const size = width * height;
  const buffers = {
    width, height, bytes: size,
    current: new Uint8Array(size),
    previous: new Uint8Array(size),
    count: 0,
    swaps: 0,
    swap() {
      const held = buffers.current;
      buffers.current = buffers.previous;
      buffers.previous = held;
      buffers.swaps += 1;
    },
  };
  return buffers;
}

/**
 * Colour (RGBA, as a canvas gives it) to grey, written into an existing buffer.
 * Weights follow how bright each colour looks to people (about 30% red, 59% green, 11% blue).
 * @param {Uint8ClampedArray|Uint8Array} rgba @param {Uint8Array} out  length = rgba.length / 4
 */
export function toGray(rgba, out) {
  for (let i = 0, p = 0; i < out.length; i += 1, p += 4) {
    out[i] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
  }
}

/**
 * The analysis size for a video: a fixed width, the height from the video's shape (even number).
 * @param {number} videoWidth @param {number} videoHeight @param {number} width
 */
export function analysisSize(videoWidth, videoHeight, width) {
  const ratio = videoWidth > 0 && videoHeight > 0 ? videoHeight / videoWidth : 9 / 16;
  return { width, height: Math.max(2, Math.round((width * ratio) / 2) * 2) };
}
