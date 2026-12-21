// Small JPEG pictures for the findings database: a face (from its 112 × 112 reading picture) and a
// person (a crop of the full-size video). The picture is drawn at once, so the bitmap it came from
// may be closed straight after the call; the encoding itself runs without blocking the page.
const QUALITY = 0.85;

function sheet(w, h) {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

/** The canvas as a JPEG data URL (null if it cannot be encoded). */
export async function encodeJpeg(canvas, quality = QUALITY) {
  try {
    if (typeof canvas.convertToBlob !== 'function') return canvas.toDataURL('image/jpeg', quality);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let text = '';
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return `data:image/jpeg;base64,${btoa(text)}`;
  } catch {
    return null;
  }
}

/**
 * Part of `source` (an ImageBitmap, canvas or video) drawn now onto a new canvas, scaled down to fit
 * `maxSide` (longest side) or `maxHeight`.
 * @param {{ maxSide?: number, maxHeight?: number, crop?: { x: number, y: number, w: number, h: number } }} [options] crop: 0..1
 * @returns {{ canvas: OffscreenCanvas | HTMLCanvasElement, width: number, height: number, sourceHeight: number } | null}
 *   null when there is nothing to draw (or the source's pixels cannot be read)
 */
export function snapshot(source, { maxSide = Infinity, maxHeight = Infinity, crop = { x: 0, y: 0, w: 1, h: 1 } } = {}) {
  const fullW = source.videoWidth ?? source.width;
  const fullH = source.videoHeight ?? source.height;
  const sx = Math.max(0, Math.round(crop.x * fullW));
  const sy = Math.max(0, Math.round(crop.y * fullH));
  const sw = Math.min(fullW - sx, Math.round(crop.w * fullW));
  const sh = Math.min(fullH - sy, Math.round(crop.h * fullH));
  if (!(sw > 1 && sh > 1)) return null;
  const scale = Math.min(1, maxSide / Math.max(sw, sh), maxHeight / sh);
  const canvas = sheet(Math.max(1, Math.round(sw * scale)), Math.max(1, Math.round(sh * scale)));
  try {
    canvas.getContext('2d', { willReadFrequently: true }).drawImage(source, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  } catch {
    return null; // a picture from another site cannot be read
  }
  return { canvas, width: canvas.width, height: canvas.height, sourceHeight: sh };
}

/**
 * A JPEG data URL of `source`, scaled to at most `maxSide`. `source` is drawn before this returns
 * its promise, so the caller may close it right away.
 * @returns {Promise<string | null>}
 */
export function jpegOf(source, options = {}) {
  const shot = snapshot(source, { maxSide: 160, ...options });
  return shot ? encodeJpeg(shot.canvas) : Promise.resolve(null);
}
