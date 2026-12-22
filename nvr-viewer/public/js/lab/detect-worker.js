// Object identification in a background worker, so the camera picture and the page never wait for it.
// The lab sends pictures (the whole frame and close-ups); this worker runs the detector on each and
// answers with one merged list of boxes in 0..1 of the whole frame. Several labs may have requests open
// at once (turns.js slots): with the TensorRT service their pictures go to the card together.
// Detector: RF-DETR Nano (80 kinds; the default) or D-FINE S (366 kinds), engine-detr.js, where the
// graphics card can run it; otherwise MediaPipe EfficientDet (80 kinds, engine-mediapipe.js).
//
// Messages in:  { type: 'init', choice?: { model: 'rfdetr' | 'dfine', size: number } }
//               { type: 'choose', id, choice } (loads that detector; answers { type: 'result', id, ready })
//               { type: 'detect', id, evenLight: boolean, size?: number, jobs: [{ bitmap: ImageBitmap, crop: Rect | null }] }
//                 (each picture stretched to the look's size: the chosen whole-picture size, or `size` for close-ups)
//               { type: 'scan', id, evenLight: boolean, grid: number, bitmap: ImageBitmap } (room-scan.js)
//               { type: 'faces', id, minFaceSide, frameWidth, frameHeight, jobs: [{ bitmap, crop: Rect }] }
//                 (engine-faces.js, loaded on first use)
// Messages out: { type: 'ready', engine, model, choice, note } | { type: 'failed', message }
//               { type: 'result', id, detections, ms, lightMs, backend?, serviceUp } | { type: 'error', id, message }
//               { type: 'unhealthy', reason } (a model run never finished: the page replaces this worker)
//               serviceUp: whether the TensorRT service is connected now (null where there is none)
// On the lab dev server, the detector and the face models run on this PC's TensorRT service when it is up
// (tools/lab/ai-native.js, served only there); WebGPU here whenever it is not. `backend` says which.
import { dropLookalikes, mapCropDetections, mergeDetections } from './objects.js';
import { DEFAULT_CHOICE, loadDetr } from './engine-detr.js';
import { loadMediaPipe } from './engine-mediapipe.js';
import { backendOf, scanPicture } from './room-scan.js';
import { loadFaces } from './engine-faces.js';
import { bodyColors } from './appearance.js';
import { isStuck } from './watchdog.js';

// People's clothing colours are read here, from the very picture the detector saw (people.js uses
// them to keep people apart): each person's box squeezed to a few pixels, then counted.
const COLOR_SIZE = { w: 16, h: 32 };
const COLOR_MIN_SCORE = 0.3;
const MIN_PERSON_PX = 6;
let colorSheet = null;

let detector = null;
let faces = null; // a promise, so two quick requests load the face models once
let native = null; // the TensorRT service client, or null where there is none (the deployed app)
const NATIVE_CLIENT = new URL('../../lab-tools/ai-native.js', import.meta.url).href;
const NATIVE_WAIT_MS = 1500; // how long loading waits for the service before WebGPU alone is reported

/** The TensorRT service client when this server offers it (it keeps reconnecting by itself), else null. */
async function startNative() {
  try {
    const { createNativeClient } = await import(NATIVE_CLIENT);
    const client = createNativeClient();
    await Promise.race([client.connect(), new Promise((r) => { setTimeout(r, NATIVE_WAIT_MS); })]);
    return client;
  } catch {
    return null; // not the lab dev server
  }
}

/** The chosen transformer detector; if it cannot run here, the fallback, with a note saying why. */
async function load(choice = DEFAULT_CHOICE) {
  native ??= await startNative();
  let next;
  let note;
  try {
    next = await loadDetr({ native, choice });
    note = next.note;
  } catch (err) {
    next = await loadMediaPipe();
    note = `The transformer detector could not run here (${err?.message || err}), so the smaller fallback model is used.`;
  }
  const old = detector;
  detector = next;
  if (old && old !== next) old.close?.();
  return { note };
}

const serviceUp = () => (native ? Boolean(native.state().connected) : null);

/** A failed request: answered with its error; a stuck model also tells the page to replace this worker. */
function failed(id, err) {
  self.postMessage({ type: 'error', id, message: err?.message || String(err) });
  if (isStuck(err)) self.postMessage({ type: 'unhealthy', reason: err.message });
}

const readyMessage = (note) => ({ type: 'ready', engine: detector.engine, model: detector.model, choice: detector.choice ?? null, note });

function colorsOf(bitmap, b) {
  const sw = b.w * bitmap.width;
  const sh = b.h * bitmap.height;
  if (sw < MIN_PERSON_PX || sh < MIN_PERSON_PX) return null;
  colorSheet ??= new OffscreenCanvas(COLOR_SIZE.w, COLOR_SIZE.h).getContext('2d', { willReadFrequently: true });
  colorSheet.drawImage(bitmap, b.x * bitmap.width, b.y * bitmap.height, sw, sh, 0, 0, COLOR_SIZE.w, COLOR_SIZE.h);
  return bodyColors(colorSheet.getImageData(0, 0, COLOR_SIZE.w, COLOR_SIZE.h).data, COLOR_SIZE.w, COLOR_SIZE.h);
}

/** People's boxes with their clothing colours (boxes 0..1 of `bitmap`). */
const withColors = (boxes, bitmap) => boxes.map((b) => (b.label === 'person' && b.score >= COLOR_MIN_SCORE
  ? { ...b, colors: colorsOf(bitmap, b) } : b));

/** Each job's boxes: in batches where the detector takes them (D-FINE), else one by one. */
async function boxesOf(jobs, evenLight, size) {
  if (!detector.lookMany) {
    const out = [];
    let lightMs = 0;
    for (const { bitmap } of jobs) {
      const look = await detector.look(bitmap, evenLight);
      out.push(look.boxes);
      lightMs += look.lightMs;
    }
    return { boxes: out, lightMs };
  }
  // All at once: the engine batches them (the service up to 8 together, WebGPU a few at a time).
  return detector.lookMany(jobs.map((j) => j.bitmap), evenLight, size);
}

async function detect({ id, jobs, evenLight, keepCutPeople = false, size }) {
  const start = performance.now();
  try {
    const found = [];
    const { boxes: all, lightMs, backend } = await boxesOf(jobs, evenLight, size);
    jobs.forEach(({ bitmap, crop }, i) => {
      const boxes = withColors(all[i], bitmap);
      found.push(...(crop ? mapCropDetections(boxes, crop, { keepCutPeople }) : boxes));
    });
    self.postMessage({
      type: 'result', id, detections: dropLookalikes(mergeDetections(found)), ms: performance.now() - start, lightMs, backend, serviceUp: serviceUp(),
    });
  } catch (err) {
    failed(id, err);
  } finally {
    for (const { bitmap } of jobs) bitmap.close();
  }
}

/** One scan for the room inventory: the whole picture and its quarters. */
async function scan({ id, bitmap, evenLight, grid }) {
  const start = performance.now();
  try {
    const backends = [];
    const look = async (picture, even) => {
      const answer = await detector.look(picture, even);
      backends.push(answer.backend);
      return answer;
    };
    const { detections, lightMs } = await scanPicture(bitmap, look, { evenLight, grid });
    self.postMessage({ type: 'result', id, detections, ms: performance.now() - start, lightMs, backend: backendOf(backends), serviceUp: serviceUp() });
  } catch (err) {
    failed(id, err);
  } finally {
    bitmap.close();
  }
}

/** Faces in close-ups cut at full size; the thumbnails are handed over with the answer. */
async function findFaces({ id, jobs, minFaceSide, frameWidth, frameHeight }) {
  const start = performance.now();
  try {
    faces ??= loadFaces({ native });
    const engine = await faces;
    const found = await engine.find(jobs, { minFaceSide, frameWidth, frameHeight });
    const thumbs = found.map((f) => f.thumb).filter(Boolean);
    self.postMessage({ type: 'result', id, faces: found, engine: engine.engine, ms: performance.now() - start, serviceUp: serviceUp() }, thumbs);
  } catch (err) {
    if (faces && !(await faces.then(() => true, () => false))) faces = null; // loading failed: try again next time
    failed(id, err);
  } finally {
    for (const { bitmap } of jobs) bitmap.close();
  }
}

self.onmessage = ({ data }) => {
  if (data?.type === 'init') {
    load(data.choice).then(
      ({ note }) => self.postMessage(readyMessage(note)),
      (err) => self.postMessage({ type: 'failed', message: err?.message || String(err) }),
    );
  } else if (data?.type === 'choose') {
    load(data.choice).then(
      ({ note }) => self.postMessage({ type: 'result', id: data.id, ready: readyMessage(note) }),
      (err) => self.postMessage({ type: 'error', id: data.id, message: err?.message || String(err) }),
    );
  } else if (data?.type === 'detect') {
    if (detector) detect(data);
    else for (const { bitmap } of data.jobs ?? []) bitmap.close();
  } else if (data?.type === 'faces') {
    findFaces(data);
  } else if (data?.type === 'scan') {
    if (detector) scan(data);
    else data.bitmap?.close();
  }
};
