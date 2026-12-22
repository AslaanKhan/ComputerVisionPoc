// Object detection for the Motion lab: names what is in the picture (person, chair, phone, laptop…) with
// RF-DETR Nano (80 kinds; the default) or D-FINE S (366 kinds), chosen in the lab, or where neither can run
// Google MediaPipe EfficientDet, all served from this app
// (public/vendor/vision, installed by `npm run vision`). The model runs in a background worker
// (detect-worker.js); this side cuts the pictures out of the video and hands them over.
// The worker is watched: every request has a time limit (request-queue.js), and a worker that misses one,
// says it is stuck (a WebGPU run that never ended) or fails is thrown away and a new one is loaded with the
// same detector, so the lab carries on by itself. `health()` says what is going on, for the lab's status.

import { createRequestQueue } from './request-queue.js';
import { StuckError } from './watchdog.js';

const LOAD_TIMEOUT_MS = 180000; // the first visit downloads about 70 MB
const FACE_CROP_WIDTH = 1280; // face close-ups keep their full size up to this: faces need every pixel
// How long the worker may take to answer. Normal answers take 0.05–0.4 s (TensorRT) or 0.2–1.4 s (WebGPU);
// a room scan is five looks; the first face look loads the face models.
export const ANSWER_MS = Object.freeze({ detect: 12000, scan: 30000, faces: 20000, choose: LOAD_TIMEOUT_MS });
const FIRST_FACES_MS = 120000; // the first face look downloads and loads the face models (about 40 MB)
const MAX_IN_FLIGHT = 8; // as many as labs may hold a turn at once (lab-shared.js NATIVE_TURN_SLOTS)
const MAX_WAITING = 4; // past this the oldest waiting look is dropped: its frame is old by now
// A failed restart, or a restart of a worker that never answered since the last one (stuck again at
// once), waits this long first, doubling up to RESTART_MAX_MS; an answer resets it.
const RESTART_FIRST_MS = 2000;
const RESTART_MAX_MS = 60000;

/**
 * @typedef {{ x: number, y: number, w: number, h: number }} Rect 0..1 of the whole picture
 * @typedef {Rect & { label: string, score: number }} Detection
 * @typedef {{ model: 'rfdetr' | 'dfine', size: number }} Choice the detector and its whole-picture size
 * @typedef {{ state: 'loading' | 'ok' | 'restarting' | 'closed', backend: string, serviceUp: boolean | null,
 *   lastAnswerAt: number, restarts: number, reason: string, waitingMs: number }} Health
 *   backend: where the last answer ran ('tensorrt', 'webgpu', 'mixed'); serviceUp: whether the TensorRT
 *   service is connected (null where there is none); waitingMs: how long the oldest open request has waited
 * @typedef {{ engine: string, model: string, note: string, choice: Choice | null,
 *   choose: (choice: Choice) => Promise<void>,
 *   detect: (video: HTMLVideoElement, options: { width?: number, crops: Rect[], cropWidth: number, evenLight: boolean, whole?: boolean })
 *     => Promise<{ detections: Detection[], ms: number, lightMs: number }>,
 *   scan: (bitmap: ImageBitmap, options: { evenLight: boolean, grid: number })
 *     => Promise<{ detections: Detection[], ms: number, lightMs: number }>,
 *   faces: (video: HTMLVideoElement, options: { minFaceSide: number, crops: Rect[] })
 *     => Promise<{ faces: object[], engine: string, ms: number }>,
 *   health: () => Health, close: () => void }} Detector
 */

const defaultWorker = () => new Worker(new URL('./detect-worker.js', import.meta.url), { type: 'module' });
const closeAll = (bitmaps) => bitmaps.forEach((b) => { try { b?.close?.(); } catch { /* already closed */ } });

/**
 * Starts the worker and waits until the model is loaded.
 * @param {{ choice?: Choice, onBackend?: (backend: string) => void, makeWorker?: () => Worker,
 *   answerMs?: Record<string, number>, loadMs?: number, now?: () => number,
 *   setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} [options] onBackend: told where each
 *   look ran ('tensorrt', 'webgpu', 'mixed'), so the lab can let several cameras look at once on the service;
 *   the rest are for tests
 * @returns {Promise<Detector>} rejects with a plain message when it cannot run here
 */
export function createDetector({
  choice, onBackend = () => {}, makeWorker = defaultWorker, answerMs = ANSWER_MS, loadMs = LOAD_TIMEOUT_MS,
  now = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  let worker = null;
  let info = null;
  let closed = false;
  let restarting = false;
  let retryTimer = null;
  let restartMs = RESTART_FIRST_MS;
  let wanted = choice; // the detector asked for last (kept across restarts)
  let answered = true; // whether the current worker has answered anything yet
  let facesLoaded = false; // the face models load on the first face look: it gets longer
  const limitOf = (type) => (type === 'faces' && !facesLoaded ? FIRST_FACES_MS : answerMs[type] ?? ANSWER_MS.detect);
  const health = { state: 'loading', backend: '', serviceUp: null, lastAnswerAt: 0, restarts: 0, reason: '' };
  const queue = createRequestQueue({
    send: (message, transfer) => worker.postMessage(message, transfer),
    maxInFlight: MAX_IN_FLIGHT, maxWaiting: MAX_WAITING, timeoutMs: limitOf,
    onStuck: (type) => restart(`no answer to a ${type} request in ${Math.round(limitOf(type) / 1000)} s`),
    keep: (message) => message.type === 'choose', now, setTimer, clearTimer,
  });

  function onAnswer(data) {
    if (data.type === 'unhealthy') { restart(data.reason || 'the worker said it is stuck'); return; }
    const ok = data.type === 'result';
    if (ok) {
      health.lastAnswerAt = now();
      answered = true;
      restartMs = RESTART_FIRST_MS;
      if (data.faces) facesLoaded = true;
      if (data.backend) { health.backend = data.backend; onBackend(data.backend); }
      if (data.serviceUp !== undefined) health.serviceUp = data.serviceUp;
    }
    const taken = queue.settle(data.id, ok, ok ? data : new Error(data.message));
    if (!taken) closeAll((data.faces ?? []).map((f) => f.thumb)); // a late answer: its thumbnails are ours to free
  }

  /** A new worker with the detector `wanted` loaded; resolves with its ready message. */
  function boot(wanted) {
    return new Promise((resolve, reject) => {
      const w = makeWorker();
      worker = w;
      const timer = setTimer(() => fail('Object identification took too long to load.'), loadMs);
      function fail(message) {
        clearTimer(timer);
        w.terminate();
        if (worker === w) worker = null;
        reject(new Error(message));
      }
      w.onerror = (e) => { e.preventDefault?.(); fail(`Object identification could not start: ${e.message || 'worker error'}`); };
      w.onmessage = ({ data }) => {
        if (data?.type === 'failed') { fail(data.message); return; }
        if (data?.type !== 'ready') return;
        clearTimer(timer);
        w.onerror = (e) => { e.preventDefault?.(); if (worker === w) restart(`worker error: ${e.message || 'unknown'}`); };
        w.onmessage = ({ data: answer }) => { if (worker === w) onAnswer(answer); };
        resolve(data);
      };
      w.postMessage({ type: 'init', choice: wanted });
    });
  }

  /**
   * Throws the worker away and loads a new one with the same detector. A worker stuck again before it ever
   * answered, or one that cannot load, is tried again later, each time after a longer wait.
   */
  function restart(reason) {
    if (restarting || closed) return;
    restarting = true;
    Object.assign(health, { state: 'restarting', reason, backend: '' });
    queue.failAll(new StuckError(`the detection worker is being restarted: ${reason}`));
    try { worker?.terminate(); } catch { /* already gone */ }
    worker = null;
    const waitMs = answered ? 0 : restartMs;
    if (waitMs) {
      health.reason = `${reason}; it was stuck again at once, so the next try is in ${Math.round(waitMs / 1000)} s`;
      restartMs = Math.min(RESTART_MAX_MS, restartMs * 2);
    }
    retryTimer = setTimer(() => { retryTimer = null; reload(reason); }, waitMs);
  }

  function reload(reason) {
    if (closed) return;
    answered = false;
    boot(wanted).then((ready) => {
      if (closed) { worker?.terminate(); return; }
      info = ready;
      restarting = false;
      Object.assign(health, { state: 'ok', restarts: health.restarts + 1 });
    }, (err) => {
      if (closed) return;
      health.reason = `${reason}; loading again failed (${err.message}), trying in ${Math.round(restartMs / 1000)} s`;
      retryTimer = setTimer(() => { retryTimer = null; reload(reason); }, restartMs);
      restartMs = Math.min(RESTART_MAX_MS, restartMs * 2);
    });
  }

  function ask(message, transfer) {
    if (health.state !== 'ok') {
      closeAll(transfer);
      return Promise.reject(new StuckError(health.state === 'closed' ? 'closed' : `the detection worker is restarting (${health.reason})`));
    }
    return queue.ask(message, transfer);
  }

  const api = Object.freeze({
    get engine() { return info.engine; },
    get model() { return info.model; },
    get note() { return info.note || ''; },
    get choice() { return info.choice ?? null; },
    /** Loads another detector (or size) in the worker; looks already asked for finish with the old one. */
    async choose(next) {
      const { ready: now } = await ask({ type: 'choose', choice: next }, []);
      info = now;
      wanted = next;
    },
    /** The whole picture (unless `whole` is false) and close-ups, as one merged list. */
    async detect(video, { width, crops, cropWidth, evenLight, whole = true, size }) {
      if (health.state !== 'ok') return ask({ type: 'detect' }, []); // fails at once, before cutting pictures
      const cuts = crops.map((c) => closeUp(video, c, cropWidth));
      const jobs = await cutAll(whole ? [wholePicture(video, width), ...cuts] : cuts);
      return ask({ type: 'detect', jobs, evenLight, keepCutPeople: !whole, size }, jobs.map((j) => j.bitmap));
    },
    /** Scans one picture (handed over: do not use the bitmap afterwards) for the room inventory. */
    scan(bitmap, { evenLight, grid }) {
      return ask({ type: 'scan', bitmap, evenLight, grid }, [bitmap]);
    },
    /**
     * Faces in parts of the frame, cut at full size (loads the face models the first time). A crop
     * with a `source` ({ bitmap, region }: an earlier, sharper frame of that part) is cut from it;
     * the others from the video's current frame. The source bitmaps stay the caller's.
     */
    async faces(video, { minFaceSide, crops }) {
      if (health.state !== 'ok') return ask({ type: 'faces' }, []);
      const jobs = await cutAll(crops.map((c) => closeUp(video, c, FACE_CROP_WIDTH, c.source)));
      return ask({ type: 'faces', jobs, minFaceSide, frameWidth: video.videoWidth, frameHeight: video.videoHeight },
        jobs.map((j) => j.bitmap));
    },
    /** How the worker is doing (see Health). */
    health: () => ({ ...health, waitingMs: queue.oldestMs() }),
    close() {
      closed = true;
      health.state = 'closed';
      if (retryTimer) clearTimer(retryTimer);
      queue.failAll(new Error('closed'));
      try { worker?.terminate(); } catch { /* already gone */ }
      worker = null;
    },
  });

  return boot(choice).then((ready) => {
    info = ready;
    health.state = 'ok';
    return api;
  });
}

/** All the pictures, or the first error with the ones already cut closed (a source frame may be closed meanwhile). */
async function cutAll(cuts) {
  const done = await Promise.allSettled(cuts);
  const failed = done.find((d) => d.status === 'rejected');
  if (!failed) return done.map((d) => d.value);
  closeAll(done.filter((d) => d.status === 'fulfilled').map((d) => d.value.bitmap));
  throw failed.reason;
}

/** The whole frame, scaled down to `width` (the detector then stretches it to the chosen size, 640 by default). */
async function wholePicture(video, width) {
  const scale = Math.min(1, width / video.videoWidth);
  const bitmap = await createImageBitmap(video, {
    resizeWidth: Math.round(video.videoWidth * scale), resizeHeight: Math.round(video.videoHeight * scale), resizeQuality: 'medium',
  });
  return { bitmap, crop: null };
}

/**
 * Where a crop (0..1 of the frame) lies in a picture that shows `region` of the frame, in whole
 * pixels of that picture, kept inside it; and the part of the frame those pixels show.
 * @returns {{ sx: number, sy: number, sw: number, sh: number, crop: { x: number, y: number, w: number, h: number } }}
 */
export function cutInside(crop, region, width, height) {
  const kx = width / region.w;
  const ky = height / region.h;
  const sx = Math.min(width - 1, Math.max(0, Math.round((crop.x - region.x) * kx)));
  const sy = Math.min(height - 1, Math.max(0, Math.round((crop.y - region.y) * ky)));
  const sw = Math.max(1, Math.min(width - sx, Math.round(crop.w * kx)));
  const sh = Math.max(1, Math.min(height - sy, Math.round(crop.h * ky)));
  return { sx, sy, sw, sh, crop: { x: region.x + sx / kx, y: region.y + sy / ky, w: sw / kx, h: sh / ky } };
}

const WHOLE = { x: 0, y: 0, w: 1, h: 1 };

/**
 * A part of the frame cut at full size, so small things there get more pixels: from the video's
 * current frame, or from `source` (an earlier frame's bitmap showing `source.region` of the frame).
 */
async function closeUp(video, crop, maxWidth, source = null) {
  const picture = source?.bitmap ?? video;
  const region = source?.region ?? WHOLE;
  const { sx, sy, sw, sh, crop: cut } = cutInside(crop, region, picture.videoWidth ?? picture.width, picture.videoHeight ?? picture.height);
  const scale = Math.min(1, maxWidth / Math.max(sw, sh));
  const bitmap = await createImageBitmap(picture, sx, sy, sw, sh, {
    resizeWidth: Math.max(1, Math.round(sw * scale)), resizeHeight: Math.max(1, Math.round(sh * scale)), resizeQuality: 'medium',
  });
  // The crop actually cut (whole pixels), so boxes map back exactly.
  return { bitmap, crop: cut };
}
