// The fallback object detector: Google MediaPipe with EfficientDet (80 everyday kinds), for computers
// whose graphics card cannot run D-FINE. Loaded inside the detection worker (detect-worker.js).
import { evenOutLight } from './contrast.js';

const VISION_DIR = new URL('../../vendor/vision/', import.meta.url);
// On the graphics card the more accurate Lite2 costs about 40 ms a look; on the processor it would cost
// about 400 ms, so there the small Lite0 is used.
const MODELS = Object.freeze({
  accurate: { name: 'EfficientDet-Lite2 (80 kinds)', url: new URL('models/efficientdet_lite2.tflite', VISION_DIR).href },
  fast: { name: 'EfficientDet-Lite0 (80 kinds)', url: new URL('models/efficientdet_lite0.tflite', VISION_DIR).href },
});
// Weak hints are wanted: the lab adds them up over time (evidence.js) instead of trusting one look.
const SCORE_THRESHOLD = 0.12;
const MAX_RESULTS = 25;
export const NOT_INSTALLED = 'Object identification is not installed on this server (run "npm run vision").';

async function fetchModel(model) {
  const res = await fetch(model.url).catch(() => null);
  return res?.ok ? new Uint8Array(await res.arrayBuffer()) : null;
}

async function createDetector() {
  const vision = await import(new URL('vision_bundle.mjs', VISION_DIR).href).catch(() => null);
  if (!vision) throw new Error(NOT_INSTALLED);
  const { FilesetResolver, ObjectDetector } = vision;
  // `true`: the engine build that loads as a module, which is what a module worker can load.
  const files = await FilesetResolver.forVisionTasks(new URL('wasm', VISION_DIR).href, true);
  const create = (buffer, delegate) => ObjectDetector.createFromOptions(files, {
    baseOptions: { modelAssetBuffer: buffer, delegate },
    ...(delegate === 'GPU' ? { canvas: new OffscreenCanvas(1, 1) } : {}),
    runningMode: 'IMAGE', scoreThreshold: SCORE_THRESHOLD, maxResults: MAX_RESULTS,
  });
  const fast = await fetchModel(MODELS.fast);
  if (!fast) throw new Error(NOT_INSTALLED);
  const accurate = await fetchModel(MODELS.accurate);
  for (const [buffer, model, delegate] of [[accurate, MODELS.accurate, 'GPU'], [fast, MODELS.fast, 'GPU']]) {
    if (!buffer) continue;
    try {
      return { detector: await create(buffer, delegate), engine: 'graphics card', model: model.name };
    } catch {
      // no usable graphics card here: try the next option
    }
  }
  return { detector: await create(fast, 'CPU'), engine: 'processor', model: MODELS.fast.name };
}

/**
 * @returns {Promise<{ engine: string, model: string,
 *   look: (bitmap: ImageBitmap, evenLight: boolean) => Promise<{ boxes: object[], lightMs: number }>,
 *   close: () => void }>}
 */
export async function loadMediaPipe() {
  const { detector, engine, model } = await createDetector();
  let scratch = null;

  /** The picture with its light evened out (contrast.js), ready for the model. */
  function evened(bitmap) {
    if (!scratch || scratch.width !== bitmap.width || scratch.height !== bitmap.height) {
      scratch = new OffscreenCanvas(bitmap.width, bitmap.height);
    }
    const ctx = scratch.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    const image = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    evenOutLight(image.data, image.width, image.height, image.data);
    return image;
  }

  return {
    engine,
    model,
    async look(bitmap, evenLight) {
      const start = performance.now();
      const input = evenLight ? evened(bitmap) : bitmap;
      const lightMs = evenLight ? performance.now() - start : 0;
      const boxes = detector.detect(input).detections.map((d) => {
        const b = d.boundingBox;
        const c = d.categories?.[0];
        return {
          label: c?.categoryName || 'thing', score: c?.score ?? 0,
          x: b.originX / bitmap.width, y: b.originY / bitmap.height, w: b.width / bitmap.width, h: b.height / bitmap.height,
        };
      });
      return { boxes, lightMs };
    },
    close: () => detector.close(),
  };
}
