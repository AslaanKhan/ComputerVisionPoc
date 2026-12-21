// The main object detector: D-FINE trained on Objects365 (366 kinds), run on the graphics card with
// ONNX Runtime Web (WebGPU). Loaded inside the detection worker (detect-worker.js). Several pictures go
// through the model as one batch, and at a chosen size (measured on this PC with Brave: one 640 picture
// 76 ms, two 69 ms together; four 320 pictures 54 ms together). Throws when this computer cannot run
// it, and the worker falls back to MediaPipe.
import { evenOutLight } from './contrast.js';
import { decode, INPUT_SIZE, kindNames, toInput } from './dfine.js';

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
 * @returns {Promise<{ engine: string, model: string,
 *   look: (bitmap: ImageBitmap, evenLight: boolean) => Promise<{ boxes: object[], lightMs: number }>,
 *   lookMany: (bitmaps: ImageBitmap[], evenLight: boolean, size?: number) => Promise<{ boxes: object[][], lightMs: number }>,
 *   close: () => void }>}
 */
export async function loadDfine() {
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

  /** Up to MAX_BATCH pictures, each stretched to size × size, in one run; boxes per picture. */
  async function lookMany(bitmaps, evenLight, size = INPUT_SIZE) {
    const batch = bitmaps.length;
    const ctx = sheetOf(size);
    const input = inputOf(size, batch);
    const plane = 3 * size * size;
    let lightMs = 0;
    bitmaps.forEach((bitmap, i) => {
      ctx.drawImage(bitmap, 0, 0, size, size);
      const image = ctx.getImageData(0, 0, size, size);
      const start = performance.now();
      if (evenLight) evenOutLight(image.data, size, size, image.data);
      lightMs += evenLight ? performance.now() - start : 0;
      toInput(image.data, input.subarray(i * plane, (i + 1) * plane), size);
    });
    const out = await session.run({ [inputName]: new ort.Tensor('float32', input, [batch, 3, size, size]) });
    const [, guesses, kinds] = out.logits.dims;
    const boxes = bitmaps.map((_, i) => decode(
      out.logits.data.subarray(i * guesses * kinds, (i + 1) * guesses * kinds),
      out.pred_boxes.data.subarray(i * guesses * 4, (i + 1) * guesses * 4), guesses, kinds, names, MIN_SCORE,
    ));
    return { boxes, lightMs };
  }

  return {
    engine: 'graphics card',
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
