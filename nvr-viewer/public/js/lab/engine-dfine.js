// The main object detector: D-FINE trained on Objects365 (366 kinds), run on the graphics card with
// ONNX Runtime Web (WebGPU). Loaded inside the detection worker (detect-worker.js). Several pictures go
// through the model as one batch, and at a chosen size (measured on this PC with Brave: one 640 picture
// 76 ms, two 69 ms together; four 320 pictures 54 ms together). Throws when this computer cannot run
// it, and the worker falls back to MediaPipe.
// When the lab dev server offers the TensorRT service (`native`, tools/lab/ai-native.js), the same
// pictures go there first (one 640 picture about 25 ms there and back, four 320 about 30 ms) and are
// decoded the same way; whenever it cannot take them, WebGPU runs them here as before.
import { evenOutLight } from './contrast.js';
import { decode, decodeBest, INPUT_SIZE, kindNames, toInput } from './dfine.js';

const VENDOR = new URL('../../vendor/', import.meta.url);
const MODEL = new URL('dfine/dfine_s_obj365.onnx', VENDOR).href;
const CONFIG = new URL('dfine/dfine_s_obj365.config.json', VENDOR).href;
// Weak hints are wanted (the lab adds them up over time); below this D-FINE's guesses are mostly empty.
const MIN_SCORE = 0.2;
const QUIET = 3; // ONNX Runtime's "errors only": its notes about which steps run where are not problems
export const MAX_BATCH = 4;

async function hasGraphicsCard() {
  try {
    return Boolean(await self.navigator?.gpu?.requestAdapter());
  } catch {
    return false;
  }
}

/**
 * @param {{ native?: object | null }} [options] the TensorRT service client, when there is one
 * @returns {Promise<{ engine: string, model: string,
 *   look: (bitmap: ImageBitmap, evenLight: boolean) => Promise<{ boxes: object[], lightMs: number }>,
 *   lookMany: (bitmaps: ImageBitmap[], evenLight: boolean, size?: number) => Promise<{ boxes: object[][], lightMs: number }>,
 *   close: () => void }>}
 */
export async function loadDfine({ native = null } = {}) {
  if (!(await hasGraphicsCard())) throw new Error('this browser offers no WebGPU graphics card');
  const configRes = await fetch(CONFIG).catch(() => null);
  if (!configRes?.ok) throw new Error('D-FINE is not installed on this server');
  const names = kindNames(await configRes.json());
  const ort = await import(new URL('ort/ort.webgpu.min.mjs', VENDOR).href);
  ort.env.wasm.wasmPaths = new URL('ort/', VENDOR).href;
  ort.env.wasm.numThreads = 1; // the graphics card does the work; no shared memory in this page anyway
  ort.env.logLevel = 'error';
  const session = await ort.InferenceSession.create(MODEL, { executionProviders: ['webgpu'], logSeverityLevel: QUIET });
  const inputName = session.inputNames[0];
  const sheets = new Map(); // size → 2D context
  const inputs = new Map(); // "size×batch" → Float32Array

  const sheetOf = (size) => {
    if (!sheets.has(size)) sheets.set(size, new OffscreenCanvas(size, size).getContext('2d', { willReadFrequently: true }));
    return sheets.get(size);
  };
  const inputOf = (size, batch) => {
    const key = `${size}x${batch}`;
    if (!inputs.has(key)) inputs.set(key, new Float32Array(batch * 3 * size * size));
    return inputs.get(key);
  };

  /** Boxes per picture from the TensorRT service, or null when it cannot take them now (WebGPU then). */
  async function lookNative(pixels, size) {
    const batch = pixels.length;
    if (!native?.has('dfine', size, batch)) return null;
    try {
      const { out } = await native.run('dfine', size, batch, pixels, { compact: true });
      const guesses = out.best_logit.dims[1];
      return pixels.map((_, i) => decodeBest(
        out.best_logit.data.subarray(i * guesses, (i + 1) * guesses), out.best_kind.data.subarray(i * guesses, (i + 1) * guesses),
        out.pred_boxes.data.subarray(i * guesses * 4, (i + 1) * guesses * 4), guesses, names, MIN_SCORE,
      ));
    } catch {
      return null; // warming up, busy, stopped or gone: the next look asks again
    }
  }

  /** Up to MAX_BATCH pictures, each stretched to size × size, in one run; boxes per picture. */
  async function lookMany(bitmaps, evenLight, size = INPUT_SIZE) {
    const batch = bitmaps.length;
    const ctx = sheetOf(size);
    const plane = 3 * size * size;
    let lightMs = 0;
    const pixels = bitmaps.map((bitmap) => {
      ctx.drawImage(bitmap, 0, 0, size, size);
      const image = ctx.getImageData(0, 0, size, size);
      const start = performance.now();
      if (evenLight) evenOutLight(image.data, size, size, image.data);
      lightMs += evenLight ? performance.now() - start : 0;
      return image.data;
    });
    const fast = await lookNative(pixels, size);
    if (fast) return { boxes: fast, lightMs, backend: 'tensorrt' };
    const input = inputOf(size, batch);
    pixels.forEach((data, i) => toInput(data, input.subarray(i * plane, (i + 1) * plane), size));
    const out = await session.run({ [inputName]: new ort.Tensor('float32', input, [batch, 3, size, size]) });
    const [, guesses, kinds] = out.logits.dims;
    const boxes = bitmaps.map((_, i) => decode(
      out.logits.data.subarray(i * guesses * kinds, (i + 1) * guesses * kinds),
      out.pred_boxes.data.subarray(i * guesses * 4, (i + 1) * guesses * 4), guesses, kinds, names, MIN_SCORE,
    ));
    return { boxes, lightMs, backend: 'webgpu' };
  }

  return {
    get engine() { return native?.state().connected ? 'graphics card (TensorRT service, WebGPU standing by)' : 'graphics card'; },
    model: 'D-FINE (366 kinds)',
    batches: true,
    async look(bitmap, evenLight) {
      const { boxes, lightMs } = await lookMany([bitmap], evenLight);
      return { boxes: boxes[0], lightMs };
    },
    lookMany,
    close: () => { session.release(); },
  };
}
