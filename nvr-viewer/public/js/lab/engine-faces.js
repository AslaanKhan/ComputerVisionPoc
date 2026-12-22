// Faces, inside the detection worker: YuNet finds faces in the frame, and SFace turns each one into
// 128 numbers for comparing (faces.js holds the arithmetic). Loaded only when face finding is turned on.
// Graphics card where it can; otherwise the processor (slower, but these models are small).
// When the lab dev server offers the TensorRT service (`native`, tools/lab/ai-native.js), both models
// run there first, on the same pixels, decoded the same way; whenever it cannot, ONNX Runtime Web here.
import {
  ALIGN_TEMPLATE, decodeYunet, faceToFrame, looksLikeFace, normalise, SFACE_SIZE, sharpness, similarityTransform, suppress,
  toSfaceInput, toYunetInput, YUNET_SIZE,
} from './faces.js';
import { StuckError, withDeadline } from './watchdog.js';

const VENDOR = new URL('../../vendor/', import.meta.url);
const YUNET = new URL('faces/face_detection_yunet_2023mar.onnx', VENDOR).href;
const SFACE = new URL('faces/face_recognition_sface_2021dec.onnx', VENDOR).href;
const QUIET = 3;
const MAX_UPSCALE = 8; // a small head close-up is enlarged up to this much for finding (reading uses its own pixels)
const YUNET_OUTPUTS = ['cls', 'obj', 'bbox', 'kps'].flatMap((k) => [8, 16, 32].map((s) => `${k}_${s}`));
const CELL = YUNET_SIZE / 2; // a quarter of the sheet, for one small close-up
const MOSAIC_MAX_PX = 480; // close-ups up to this size share a run (shrunk at most to two thirds)
const CELL_SLACK = 0.15; // a face may stick out of its quarter by this share of its size
const RUN_LIMIT_MS = 10000; // a local run (about 30 ms) not done by then never will be: the models are marked broken

/** A face found on the sheet, back in its own picture's pixels (drawn at `left`, `top`, `scale`). */
function toPicture(f, left, top, scale) {
  return {
    ...f, x: (f.x - left) / scale, y: (f.y - top) / scale, w: f.w / scale, h: f.h / scale,
    landmarks: f.landmarks.map(([x, y]) => [(x - left) / scale, (y - top) / scale]),
  };
}

/** Whether a face found on the sheet belongs to the quarter `cell` (its centre inside, not spilling far out). */
function insideCell(f, cell) {
  const cx = f.x + f.w / 2;
  const cy = f.y + f.h / 2;
  const slack = CELL_SLACK * Math.max(f.w, f.h);
  return cx >= cell.x && cx < cell.x + CELL && cy >= cell.y && cy < cell.y + CELL
    && f.x >= cell.x - slack && f.y >= cell.y - slack && f.x + f.w <= cell.x + CELL + slack && f.y + f.h <= cell.y + CELL + slack;
}

async function hasGraphicsCard() {
  try {
    return Boolean(await self.navigator?.gpu?.requestAdapter());
  } catch {
    return false;
  }
}

/** The model's outputs by name from the TensorRT service, or null when it cannot run them now. */
async function runNative(native, op, size, pixels, names) {
  if (!native?.has(op, size, 1)) return null;
  try {
    const { out } = await native.run(op, size, 1, [pixels]);
    return Object.fromEntries(names.map((name) => [name, out[name].data]));
  } catch {
    return null; // warming up, busy, stopped or gone: the next look asks again
  }
}

/**
 * @typedef {{ bitmap: ImageBitmap, crop: { x: number, y: number, w: number, h: number } }} CloseUp
 *   a part of the frame (crop, 0..1) cut at full size
 * @returns {Promise<{ engine: string,
 *   find: (closeUps: CloseUp[], options: { minFaceSide: number, frameWidth: number, frameHeight: number }) => Promise<object[]>,
 *   close: () => void }>}
 * @param {{ native?: object | null }} [options] the TensorRT service client, when there is one
 */
export async function loadFaces({ native = null } = {}) {
  const ort = await import(new URL('ort/ort.webgpu.min.mjs', VENDOR).href);
  ort.env.wasm.wasmPaths = new URL('ort/', VENDOR).href;
  ort.env.wasm.numThreads = 1;
  ort.env.logLevel = 'error';
  const gpu = await hasGraphicsCard();
  const providers = gpu ? ['webgpu', 'wasm'] : ['wasm'];
  // YuNet's model file takes only 640 × 640: measured 29 ms a run on this PC's graphics card, 67 ms on the
  // processor. Small head close-ups share one run, four to a picture (findInMosaic).
  const finder = await ort.InferenceSession.create(YUNET, { executionProviders: providers, logSeverityLevel: QUIET });
  const reader = await ort.InferenceSession.create(SFACE, { executionProviders: providers, logSeverityLevel: QUIET });
  const sheet = new OffscreenCanvas(YUNET_SIZE, YUNET_SIZE);
  const sheetCtx = sheet.getContext('2d', { willReadFrequently: true });
  const face = new OffscreenCanvas(SFACE_SIZE, SFACE_SIZE);
  const faceCtx = face.getContext('2d', { willReadFrequently: true });
  const yunetInput = new Float32Array(3 * YUNET_SIZE * YUNET_SIZE);
  const sfaceInput = new Float32Array(3 * SFACE_SIZE * SFACE_SIZE);

  /** YuNet on the sheet as drawn; its faces in sheet pixels. */
  let lastNative = false; // whether the last run went to the TensorRT service (for the engine's name)
  let broken = ''; // set when a local run never finished: every later one fails at once (the worker is replaced)

  /** One local run with a time limit. */
  async function runLocal(session, feeds, what) {
    if (broken) throw new StuckError(broken);
    try {
      return await withDeadline(session.run(feeds), RUN_LIMIT_MS, `the ${what} model did not finish a run in ${RUN_LIMIT_MS / 1000} s`);
    } catch (err) {
      if (err?.name === 'StuckError') broken = err.message;
      throw err;
    }
  }

  async function runFinder() {
    const pixels = sheetCtx.getImageData(0, 0, YUNET_SIZE, YUNET_SIZE).data;
    const fast = await runNative(native, 'yunet', YUNET_SIZE, pixels, YUNET_OUTPUTS);
    lastNative = Boolean(fast);
    if (fast) return decodeYunet(fast);
    toYunetInput(pixels, YUNET_SIZE, yunetInput);
    const out = await runLocal(finder, { [finder.inputNames[0]]: new ort.Tensor('float32', yunetInput, [1, 3, YUNET_SIZE, YUNET_SIZE]) }, 'face finding');
    return decodeYunet(Object.fromEntries(YUNET_OUTPUTS.map((name) => [name, out[name].data])));
  }

  /** Faces in one picture, in its pixels: scaled to fit 640 × 640, top-left, the rest black (as OpenCV pads). */
  async function findIn(frame) {
    const scale = Math.min(MAX_UPSCALE, YUNET_SIZE / Math.max(frame.width, frame.height));
    sheetCtx.fillStyle = '#000';
    sheetCtx.fillRect(0, 0, YUNET_SIZE, YUNET_SIZE);
    sheetCtx.drawImage(frame, 0, 0, frame.width * scale, frame.height * scale);
    return (await runFinder()).map((f) => toPicture(f, 0, 0, scale));
  }

  /** Up to four small pictures in one run, each in its own quarter of the sheet; faces per picture. */
  async function findInMosaic(frames) {
    sheetCtx.fillStyle = '#000';
    sheetCtx.fillRect(0, 0, YUNET_SIZE, YUNET_SIZE);
    const cells = frames.map((frame, i) => {
      const scale = Math.min(MAX_UPSCALE, CELL / Math.max(frame.width, frame.height));
      const cell = { x: (i % 2) * CELL, y: Math.floor(i / 2) * CELL, scale };
      sheetCtx.drawImage(frame, cell.x, cell.y, frame.width * scale, frame.height * scale);
      return cell;
    });
    const found = await runFinder();
    return cells.map((c) => found.filter((f) => insideCell(f, c)).map((f) => toPicture(f, c.x, c.y, c.scale)));
  }

  /** Faces in every close-up: small ones four to a run, larger ones (the wide quarters) one to a run. */
  async function findEach(frames) {
    const small = frames.map((f, i) => ({ f, i })).filter(({ f }) => Math.max(f.width, f.height) <= MOSAIC_MAX_PX);
    const out = new Array(frames.length);
    for (let k = 0; k < small.length; k += 4) {
      const group = small.slice(k, k + 4);
      if (group.length === 1) break; // one alone gets the whole sheet below
      const lists = await findInMosaic(group.map((g) => g.f));
      group.forEach((g, j) => { out[g.i] = lists[j]; });
    }
    for (const [i, frame] of frames.entries()) out[i] ??= await findIn(frame);
    return out;
  }

  /** The face turned upright at 112 × 112 from its close-up (full-size pixels), its numbers, sharpness and a thumbnail. */
  async function read(frame, f) {
    const [a, b, tx, ty] = similarityTransform(f.landmarks, ALIGN_TEMPLATE);
    faceCtx.setTransform(1, 0, 0, 1, 0, 0);
    faceCtx.fillStyle = '#000';
    faceCtx.fillRect(0, 0, SFACE_SIZE, SFACE_SIZE);
    faceCtx.setTransform(a, b, -b, a, tx, ty);
    faceCtx.drawImage(frame, 0, 0);
    faceCtx.setTransform(1, 0, 0, 1, 0, 0);
    const pixels = faceCtx.getImageData(0, 0, SFACE_SIZE, SFACE_SIZE).data;
    const fast = await runNative(native, 'sface', SFACE_SIZE, pixels, ['fc1']);
    let numbers = fast?.fc1;
    if (!numbers) {
      toSfaceInput(pixels, sfaceInput);
      const out = await runLocal(reader, { [reader.inputNames[0]]: new ort.Tensor('float32', sfaceInput, [1, 3, SFACE_SIZE, SFACE_SIZE]) }, 'face reading');
      numbers = out[reader.outputNames[0]].data;
    }
    const embedding = normalise(numbers);
    return { embedding, sharpness: sharpness(pixels, SFACE_SIZE, SFACE_SIZE), thumb: face.transferToImageBitmap() };
  }

  /**
   * Faces in every close-up, in 0..1 of the frame, each with the index of its close-up (`area`); one
   * seen in two overlapping close-ups is kept once. Landmarks not set like a face's: `turned`.
   */
  async function findAll(closeUps, frameWidth, frameHeight) {
    const found = [];
    const lists = await findEach(closeUps.map((c) => c.bitmap));
    for (const [area, { bitmap, crop }] of closeUps.entries()) {
      for (const f of lists[area]) {
        const whole = faceToFrame(f, crop, bitmap);
        const sizePx = Math.round(Math.max(whole.w * frameWidth, whole.h * frameHeight));
        found.push({ ...whole, score: f.score, sizePx, area, turned: !looksLikeFace(f), source: { bitmap, face: f } });
      }
    }
    return suppress(found);
  }

  return {
    get engine() { return lastNative ? 'graphics card (TensorRT service)' : gpu ? 'graphics card' : 'processor'; },
    /**
     * Faces in the close-ups. Faces smaller than `minFaceSide` pixels (of the frame), or turned away,
     * are reported but not read.
     */
    async find(closeUps, { minFaceSide, frameWidth, frameHeight }) {
      const faces = [];
      for (const { source, ...base } of await findAll(closeUps, frameWidth, frameHeight)) {
        faces.push(base.turned || base.sizePx < minFaceSide
          ? { ...base, embedding: null, thumb: null, sharpness: 0 }
          : { ...base, ...await read(source.bitmap, source.face) });
      }
      return faces;
    },
    close: () => { finder.release(); reader.release(); },
  };
}
