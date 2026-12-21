// Reading pixels, off the page's main thread. Copying a frame from the graphics card back to the
// processor (drawImage + getImageData) blocks the thread that asks for about 5–20 ms, whatever the
// picture's size: done on the page it cost layer 1 its frame rate. The lab hands this worker small
// ImageBitmaps (cheap to make from the video) and gets pixels, sharpness and JPEGs back:
//   grab        the 320 × 180 frame for layer 1 → its RGBA pixels
//   still-add   a frame for the room's still picture (kept here) · still-picture → it, as a bitmap
//   score       a person's crop → its sharpness (and, in the every-frame test, kept as a JPEG)
//   picture     a person's full-body picture → JPEG, sharpness and clothing colours (sightings)
//   session-start / session-end / pick   the every-frame test (frame-uploads.js)
// Replies carry the request's id; bitmaps sent here are always closed here.
import { createStillPicture } from './still-picture.js';
import { sharpnessScore } from './sharpness.js';
import { outfitOf } from './clothing.js';
import { createFrameUploads, toBase64 } from './frame-uploads.js';

const sheets = new Map(); // "w×h" → 2D context, reused
let still = null;
let stillPixels = null;
const uploads = createFrameUploads({ onStatus: (status) => self.postMessage({ type: 'session', status }) });

function sheet(w, h) {
  const key = `${w}x${h}`;
  if (!sheets.has(key)) {
    if (sheets.size > 24) sheets.clear(); // people's crops come in many sizes: keep a few
    sheets.set(key, new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true }));
  }
  return sheets.get(key);
}

function pixelsOf(bitmap) {
  const ctx = sheet(bitmap.width, bitmap.height);
  ctx.drawImage(bitmap, 0, 0);
  return ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
}

function grab({ id, bitmap }) {
  const start = performance.now();
  const rgba = pixelsOf(bitmap);
  const { width, height } = bitmap;
  bitmap.close();
  self.postMessage({ type: 'grab', id, rgba, width, height, ms: performance.now() - start }, [rgba.buffer]);
}

function stillAdd({ bitmap, mask, frames }) {
  const start = performance.now();
  const { width, height } = bitmap;
  if (!still || still.width !== width || still.height !== height) {
    still = createStillPicture(width, height, { frames });
    stillPixels = new Uint8ClampedArray(width * height * 4);
  }
  still.add(pixelsOf(bitmap), mask);
  bitmap.close();
  self.postMessage({ type: 'still', ms: performance.now() - start, count: still.frames() });
}

function stillPicture({ id }) {
  if (!still) { self.postMessage({ type: 'still-picture', id, bitmap: null }); return; }
  const canvas = new OffscreenCanvas(still.width, still.height);
  canvas.getContext('2d').putImageData(new ImageData(still.toRGBA(stillPixels), still.width, still.height), 0, 0);
  const bitmap = canvas.transferToImageBitmap();
  self.postMessage({ type: 'still-picture', id, bitmap }, [bitmap]);
}

function score({ id, bitmap, part, keep }) {
  const start = performance.now();
  let sharpness = 0;
  try {
    sharpness = sharpnessScore(pixelsOf(bitmap), bitmap.width, bitmap.height, part);
  } finally {
    self.postMessage({ type: 'score', id, sharpness, ms: performance.now() - start });
    if (keep && uploads.active()) uploads.add(bitmap, { ...keep, sharpness: Math.round(sharpness * 100) / 100 });
    else bitmap.close();
  }
}

async function picture({ id, bitmap, withShoes }) {
  try {
    const data = pixelsOf(bitmap);
    const outfit = outfitOf(data, bitmap.width, bitmap.height, { withShoes });
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
    const url = `data:image/jpeg;base64,${toBase64(new Uint8Array(await blob.arrayBuffer()))}`;
    self.postMessage({ type: 'picture', id, url, outfit, width: bitmap.width, height: bitmap.height });
  } catch (err) {
    self.postMessage({ type: 'error', id, message: err?.message || String(err) });
  } finally {
    bitmap.close();
  }
}

const HANDLERS = {
  grab,
  score,
  picture,
  'still-add': stillAdd,
  'still-picture': stillPicture,
  'still-reset': () => { still?.reset(); },
  'session-start': ({ session, base }) => uploads.start(session, base),
  'session-end': ({ why }) => uploads.finish(why ?? 'asked'),
  pick: ({ mark }) => uploads.pick(mark),
};

self.onmessage = ({ data }) => {
  const handler = HANDLERS[data?.type];
  if (!handler) { data?.bitmap?.close?.(); return; }
  try {
    handler(data);
  } catch (err) {
    data.bitmap?.close?.();
    if (data.id) self.postMessage({ type: 'error', id: data.id, message: err?.message || String(err) });
  }
};
