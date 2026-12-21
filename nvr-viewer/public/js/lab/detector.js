// Object detection for the Motion lab: names what is in the picture (person, chair, phone, fan… 366
// kinds) with D-FINE, or where that cannot run Google MediaPipe EfficientDet, all served from this app
// (public/vendor/vision, installed by `npm run vision`). The model runs in a background worker
// (detect-worker.js); this side cuts the pictures out of the video and hands them over.

const LOAD_TIMEOUT_MS = 180000; // the first visit downloads about 70 MB
const FACE_CROP_WIDTH = 1280; // face close-ups keep their full size up to this: faces need every pixel

/**
 * @typedef {{ x: number, y: number, w: number, h: number }} Rect 0..1 of the whole picture
 * @typedef {Rect & { label: string, score: number }} Detection
 * @typedef {{ engine: string, model: string, note: string,
 *   detect: (video: HTMLVideoElement, options: { width?: number, crops: Rect[], cropWidth: number, evenLight: boolean, whole?: boolean })
 *     => Promise<{ detections: Detection[], ms: number, lightMs: number }>,
 *   scan: (bitmap: ImageBitmap, options: { evenLight: boolean, grid: number })
 *     => Promise<{ detections: Detection[], ms: number, lightMs: number }>,
 *   faces: (video: HTMLVideoElement, options: { minFaceSide: number, crops: Rect[] })
 *     => Promise<{ faces: object[], engine: string, ms: number }>,
 *   close: () => void }} Detector
 */

/**
 * Starts the worker and waits until the model is loaded.
 * @returns {Promise<Detector>} rejects with a plain message when it cannot run here
 */
export function createDetector() {
  const worker = new Worker(new URL('./detect-worker.js', import.meta.url), { type: 'module' });
  const pending = new Map();
  let nextId = 1;

  function settleAll(err) {
    for (const job of pending.values()) job.reject(err);
    pending.clear();
  }

  function ask(message, transfer) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ ...message, id }, transfer);
      } catch (err) {
        pending.delete(id);
        transfer.forEach((bitmap) => bitmap.close()); // not handed over, so still ours to free
        reject(err);
      }
    });
  }

  function api(engine, model, note) {
    return Object.freeze({
      engine,
      model,
      note: note || '',
      /** The whole picture (unless `whole` is false) and close-ups, as one merged list. */
      async detect(video, { width, crops, cropWidth, evenLight, whole = true, size }) {
        const cuts = await Promise.all(crops.map((c) => closeUp(video, c, cropWidth)));
        const jobs = whole ? [await wholePicture(video, width), ...cuts] : cuts;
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
        const jobs = await Promise.all(crops.map((c) => closeUp(video, c, FACE_CROP_WIDTH, c.source)));
        return ask({ type: 'faces', jobs, minFaceSide, frameWidth: video.videoWidth, frameHeight: video.videoHeight },
          jobs.map((j) => j.bitmap));
      },
      close() {
        settleAll(new Error('closed'));
        worker.terminate();
      },
    });
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail('Object identification took too long to load.'), LOAD_TIMEOUT_MS);
    function fail(message) {
      clearTimeout(timer);
      worker.terminate();
      reject(new Error(message));
    }
    worker.onerror = (e) => { e.preventDefault(); fail(`Object identification could not start: ${e.message || 'worker error'}`); };
    worker.onmessage = ({ data }) => {
      if (data.type === 'ready') {
        clearTimeout(timer);
        worker.onerror = (e) => { e.preventDefault(); settleAll(new Error(e.message || 'worker error')); };
        resolve(api(data.engine, data.model, data.note));
      } else if (data.type === 'failed') {
        fail(data.message);
      } else {
        const job = pending.get(data.id);
        pending.delete(data.id);
        if (!job) return;
        if (data.type === 'result') job.resolve(data);
        else job.reject(new Error(data.message));
      }
    };
    worker.postMessage({ type: 'init' });
  });
}

/** The whole frame, scaled down to `width` (the model looks at 320 × 320 anyway). */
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
