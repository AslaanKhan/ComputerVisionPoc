// The main object detector, run inside the detection worker (detect-worker.js): RF-DETR Nano (COCO's 80
// kinds; the default) or D-FINE S (Objects365's 366 kinds; the fallback choice). Both are detection
// transformers with the same kind of answer (300 guesses, a box and kind scores each), so one engine runs
// either; rfdetr.js and dfine.js hold what differs (input, kind names).
// Where the lab dev server offers the TensorRT service (`native`, tools/lab/ai-native.js), each picture goes
// there first, one at a time through native.look(): pictures asked for at the same moment, by this camera
// or another, travel as one batch, and the next batch is on its way while one runs. Any picture the service
// cannot take now runs here on WebGPU (ONNX Runtime Web), several in one batch, one run at a time.
// If the chosen model cannot run on WebGPU in this browser (or its file is not installed), D-FINE stands in
// for WebGPU runs, and `note` says so. Throws when there is no WebGPU at all: the worker falls back to MediaPipe.
import { evenOutLight } from './contrast.js';
import * as dfine from './dfine.js';
import * as rfdetr from './rfdetr.js';
import { DEFAULT_CHOICE, normalChoice } from './detector-choice.js';
import { StuckError, withDeadline } from './watchdog.js';

const VENDOR = new URL('../../vendor/', import.meta.url);
// Weak hints are wanted (the lab adds them up over time); below this the guesses are mostly empty.
const MIN_SCORE = 0.2;
const QUIET = 3; // ONNX Runtime's "errors only": its notes about which steps run where are not problems
export const MAX_BATCH = 4; // pictures in one WebGPU run (the service takes up to 8)
// A WebGPU run normally takes 0.2–0.4 s (1.4 s the first time). One that has not finished after this never
// will (a lost graphics device): it is abandoned, the model is marked broken, and the worker is replaced.
export const GPU_RUN_LIMIT_MS = 8000; // below the page's 12 s limit for a look, so this watchdog speaks first
export { DEFAULT_CHOICE };

/**
 * What each model needs. `sizeFor(asked, chosen)`: the size a look runs at (asked: what the caller wants, e.g.
 * 320 for quick close-ups; chosen: the whole-picture size picked in the lab).
 */
export const MODELS = Object.freeze({
  rfdetr: Object.freeze({
    title: 'RF-DETR Nano', kinds: 80, sizes: rfdetr.SIZES,
    file: (size) => `rfdetr/rfdetr_n_${size}.onnx`,
    names: async () => rfdetr.KIND_NAMES,
    toInput: rfdetr.toInput,
    outputs: rfdetr.OUTPUTS,
    sizeFor: rfdetr.sizeFor,
  }),
  dfine: Object.freeze({
    title: 'D-FINE S', kinds: 366, sizes: Object.freeze([320, 640]),
    file: () => 'dfine/dfine_s_obj365.onnx',
    names: async () => {
      const res = await fetch(new URL('dfine/dfine_s_obj365.config.json', VENDOR).href).catch(() => null);
      if (!res?.ok) throw new Error('D-FINE is not installed on this server');
      return dfine.kindNames(await res.json());
    },
    toInput: (rgba, out, size) => dfine.toInput(rgba, out, size),
    outputs: Object.freeze({ boxes: 'pred_boxes', logits: 'logits' }),
    sizeFor: (asked, chosen) => asked ?? chosen,
  }),
});

async function hasGraphicsCard() {
  try {
    return Boolean(await self.navigator?.gpu?.requestAdapter());
  } catch {
    return false;
  }
}

/**
 * One ONNX Runtime Web session on WebGPU for one model file, with its kind names; runs one at a time, each
 * with a time limit. After a run missed it, every later run fails at once with a StuckError (`broken`):
 * the runs queued behind a stuck one must not wait for it.
 */
export async function webgpuModel(ort, name, size, limitMs = GPU_RUN_LIMIT_MS) {
  const spec = MODELS[name];
  const names = await spec.names();
  const session = await ort.InferenceSession.create(new URL(spec.file(size), VENDOR).href,
    { executionProviders: ['webgpu'], logSeverityLevel: QUIET });
  const inputs = new Map(); // "size×batch" → Float32Array
  let queue = Promise.resolve();
  let broken = '';
  let lastRunAt = performance.now();
  const inputOf = (s, batch) => {
    const key = `${s}x${batch}`;
    if (!inputs.has(key)) inputs.set(key, new Float32Array(batch * 3 * s * s));
    return inputs.get(key);
  };

  /** Boxes per picture (RGBA, s × s each); batches of up to MAX_BATCH, one run on the card at a time. */
  function run(pixels, s) {
    const job = queue.then(async () => {
      if (broken) throw new StuckError(broken);
      const boxes = [];
      for (let i = 0; i < pixels.length; i += MAX_BATCH) {
        const part = pixels.slice(i, i + MAX_BATCH);
        const plane = 3 * s * s;
        const input = inputOf(s, part.length);
        part.forEach((data, j) => spec.toInput(data, input.subarray(j * plane, (j + 1) * plane), s));
        const idleS = Math.round((performance.now() - lastRunAt) / 1000);
        let out;
        try {
          out = await withDeadline(session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [part.length, 3, s, s]) }),
            limitMs, `a WebGPU run did not finish in ${limitMs / 1000} s (idle ${idleS} s before it)`);
        } catch (err) {
          if (err?.name === 'StuckError') broken = err.message;
          throw err;
        }
        lastRunAt = performance.now();
        const logits = out[spec.outputs.logits];
        const pred = out[spec.outputs.boxes];
        const [, guesses, kinds] = logits.dims;
        part.forEach((_, j) => boxes.push(dfine.decode(
          logits.data.subarray(j * guesses * kinds, (j + 1) * guesses * kinds),
          pred.data.subarray(j * guesses * 4, (j + 1) * guesses * 4), guesses, kinds, names, MIN_SCORE,
        )));
      }
      return boxes;
    });
    queue = job.catch(() => {});
    return job;
  }
  return {
    name, size, names, run, sizeFixed: name === 'rfdetr',
    broken: () => broken,
    idleMs: () => performance.now() - lastRunAt,
    release: () => { Promise.resolve().then(() => session.release()).catch(() => {}); },
  };
}

/**
 * @param {{ native?: object | null, choice?: { model: string, size: number } }} [options]
 * @returns {Promise<{ engine: string, model: string, note: string, choice: { model: string, size: number },
 *   look: (bitmap: ImageBitmap, evenLight: boolean) => Promise<{ boxes: object[], lightMs: number, backend: string }>,
 *   lookMany: (bitmaps: ImageBitmap[], evenLight: boolean, size?: number) => Promise<{ boxes: object[][], lightMs: number, backend: string }>,
 *   close: () => void }>}
 */
export async function loadDetr({ native = null, choice: asked = DEFAULT_CHOICE } = {}) {
  if (!(await hasGraphicsCard())) throw new Error('this browser offers no WebGPU graphics card');
  const choice = normalChoice(asked);
  const spec = MODELS[choice.model];
  const names = await spec.names();
  const ort = await import(new URL('ort/ort.webgpu.min.mjs', VENDOR).href);
  ort.env.wasm.wasmPaths = new URL('ort/', VENDOR).href;
  ort.env.wasm.numThreads = 1; // the graphics card does the work; no shared memory in this page anyway
  ort.env.logLevel = 'error';

  // WebGPU standby: the chosen model at its whole-picture size, or D-FINE where that cannot run here.
  let note = '';
  let gpu;
  try {
    gpu = await webgpuModel(ort, choice.model, choice.size);
  } catch (err) {
    if (choice.model === 'dfine') throw err;
    gpu = await webgpuModel(ort, 'dfine', 640);
    note = `${spec.title} could not run on WebGPU here (${err?.message || err}); D-FINE S stands in when the TensorRT service cannot take a picture.`;
  }
  const sheets = new Map(); // size → 2D context
  const sheetOf = (size) => {
    if (!sheets.has(size)) sheets.set(size, new OffscreenCanvas(size, size).getContext('2d', { willReadFrequently: true }));
    return sheets.get(size);
  };

  /** Each picture's pixels at size × size (light evened out when asked). */
  function pixelsOf(bitmaps, size, evenLight) {
    const ctx = sheetOf(size);
    let lightMs = 0;
    const pixels = bitmaps.map((bitmap) => {
      ctx.drawImage(bitmap, 0, 0, size, size);
      const image = ctx.getImageData(0, 0, size, size);
      const start = performance.now();
      if (evenLight) evenOutLight(image.data, size, size, image.data);
      lightMs += evenLight ? performance.now() - start : 0;
      return image.data;
    });
    return { pixels, lightMs };
  }

  /** One picture's boxes from the service (batched with whatever else is asked now), or null (WebGPU then). */
  async function lookNative(data, size) {
    try {
      const { out, index } = await native.look(choice.model, size, data, { compact: true });
      const guesses = out.best_logit.dims[1];
      return dfine.decodeBest(
        out.best_logit.data.subarray(index * guesses, (index + 1) * guesses),
        out.best_kind.data.subarray(index * guesses, (index + 1) * guesses),
        out.pred_boxes.data.subarray(index * guesses * 4, (index + 1) * guesses * 4), guesses, names, MIN_SCORE,
      );
    } catch {
      return null; // warming up, busy, stopped or gone: the next look asks again
    }
  }

  /** Any number of pictures, each stretched to the look's size; boxes per picture. */
  async function lookMany(bitmaps, evenLight, size) {
    const runSize = spec.sizeFor(size, choice.size);
    const { pixels, lightMs } = pixelsOf(bitmaps, runSize, evenLight);
    const fast = native?.has(choice.model, runSize, 1)
      ? await Promise.all(pixels.map((data) => lookNative(data, runSize)))
      : pixels.map(() => null);
    const left = fast.map((b, i) => (b ? -1 : i)).filter((i) => i >= 0);
    if (!left.length) return { boxes: fast, lightMs, backend: 'tensorrt' };
    // WebGPU: the standby model's own size where it has fixed sizes (RF-DETR), else the look's size.
    const gpuSize = gpu.sizeFixed ? gpu.size : (gpu.name === choice.model ? runSize : (size ?? gpu.size));
    const gpuPixels = gpuSize === runSize ? left.map((i) => pixels[i]) : pixelsOf(left.map((i) => bitmaps[i]), gpuSize, evenLight).pixels;
    const slow = await gpu.run(gpuPixels, gpuSize);
    const boxes = fast.map((b, i) => b ?? slow[left.indexOf(i)]);
    return { boxes, lightMs, backend: left.length === bitmaps.length ? 'webgpu' : 'mixed' };
  }

  const title = `${spec.title} ${choice.size} (${spec.kinds} kinds)`;
  return {
    get engine() { return native?.state().connected ? 'graphics card (TensorRT service, WebGPU standing by)' : 'graphics card'; },
    model: title,
    note,
    choice,
    batches: true,
    async look(bitmap, evenLight) {
      const { boxes, lightMs, backend } = await lookMany([bitmap], evenLight);
      return { boxes: boxes[0], lightMs, backend };
    },
    lookMany,
    close: () => { gpu.release(); },
  };
}
