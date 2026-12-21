// The Motion lab's work on one frame, step by step, with how long each step took. Everything the
// steps need is made once for a frame size and reused for every frame after that.
import { createFrameBuffers, toGray } from './frames.js';
import {
  cleanMask, createBackground, findRegions, frameDifference, learnBackground, subtractBackground,
} from './motion.js';
import { blockFlow, wholeShift } from './flow.js';

/** When this share of the picture differs from the background at once, the light changed: relearn. */
const LIGHT_CHANGE_SHARE = 0.55;
/** Smoothing of the shown timings (share of the newest measurement). */
const TIMING_WEIGHT = 0.1;

/**
 * @typedef {{ threshold: number, learnRate: number, minAreaShare: number }} PipelineSettings
 * @typedef {{ gray: Uint8Array, difference: Uint8Array, foreground: Uint8Array, background: Float32Array,
 *   changed: number, foregroundCount: number, regions: Array<{x:number,y:number,w:number,h:number}>,
 *   flow: Array<{x:number,y:number,dx:number,dy:number}>, shift: { dx: number, dy: number },
 *   lightChanged: boolean }} FrameResult  regions in 0..1; flow in analysed pixels
 */

/** @param {number} width @param {number} height  analysis size */
export function createPipeline(width, height, now = () => performance.now()) {
  const size = width * height;
  const frames = createFrameBuffers(width, height);
  const background = createBackground(size);
  const difference = new Uint8Array(size);
  const foreground = new Uint8Array(size);
  const scratch = new Uint8Array(size);
  const cleaned = new Uint8Array(size);
  const work = { labels: new Int32Array(size), stack: new Int32Array(size) };
  const timings = { grey: 0, difference: 0, background: 0, regions: 0, flow: 0 };
  let lightResets = 0;

  const timed = (name, fn) => {
    const start = now();
    const value = fn();
    const took = now() - start;
    timings[name] = timings[name] ? timings[name] + (took - timings[name]) * TIMING_WEIGHT : took;
    return value;
  };

  /**
   * @param {Uint8ClampedArray} rgba one frame at the analysis size
   * @param {PipelineSettings} settings
   * @returns {FrameResult}
   */
  function run(rgba, { threshold, learnRate, minAreaShare }) {
    const { current, previous } = frames;
    timed('grey', () => toGray(rgba, current));
    const hasPrevious = frames.count > 0;
    const changed = hasPrevious ? timed('difference', () => frameDifference(previous, current, difference, threshold)) : 0;

    let lightChanged = false;
    const foregroundCount = timed('background', () => {
      let count = subtractBackground(background, current, foreground, threshold);
      if (count > size * LIGHT_CHANGE_SHARE) {
        // Lights switched, or the camera went to night mode: start learning the scene again.
        background.ready = false;
        lightChanged = true;
        lightResets += 1;
        foreground.fill(0);
        count = 0;
      }
      learnBackground(background, current, learnRate, foreground);
      return count;
    });

    const regions = timed('regions', () => {
      cleanMask(foreground, width, height, scratch, cleaned);
      return findRegions(cleaned, width, height, work, { minArea: Math.max(4, Math.round(size * minAreaShare)) })
        .map((r) => ({ x: r.x / width, y: r.y / height, w: r.w / width, h: r.h / height }));
    });

    const motion = timed('flow', () => (hasPrevious
      ? { flow: blockFlow(previous, current, width, height, { mask: cleaned }), shift: wholeShift(previous, current, width, height) }
      : { flow: [], shift: { dx: 0, dy: 0 } }));

    frames.swap();
    frames.count += 1;
    return {
      gray: frames.previous, // the frame just analysed (it became "previous" when the buffers swapped)
      difference, foreground: cleaned, background: background.mean,
      changed, foregroundCount, regions, flow: motion.flow, shift: motion.shift, lightChanged,
    };
  }

  return Object.freeze({
    width, height, run,
    /** Average milliseconds per step. */
    timings: () => ({ ...timings }),
    /** For the panel: what the double buffering did. */
    memory: () => ({ frameBytes: frames.bytes, swaps: frames.swaps, lightResets }),
  });
}
