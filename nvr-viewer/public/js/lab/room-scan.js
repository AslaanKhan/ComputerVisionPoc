// One scan of a picture for the room inventory: the detector looks at the whole picture, then at four
// overlapping quarters (each 60% of the width and height, so nothing falls in a gap), which gives small
// and far things more of the model's 640 × 640 input. The answers are put back into whole-picture
// coordinates and each thing is kept once. Works in the detection worker and in plain pages.
import { dropLookalikes, mapCropDetections, mergeDetections } from './objects.js';

export const TILE_SHARE = 0.6;

/** The areas one scan looks at, in 0..1: null for the whole picture, then the quarters. */
export function scanAreas(grid = 2) {
  if (grid < 2) return [null];
  const step = (1 - TILE_SHARE) / (grid - 1);
  const areas = [null];
  for (let row = 0; row < grid; row += 1) {
    for (let col = 0; col < grid; col += 1) areas.push({ x: col * step, y: row * step, w: TILE_SHARE, h: TILE_SHARE });
  }
  return areas;
}

/** Where the looks of one scan ran: their backend when they agree ('tensorrt', 'webgpu'), else 'mixed'. */
export function backendOf(backends) {
  const known = [...new Set(backends.filter(Boolean))];
  if (!known.length) return undefined;
  return known.length === 1 ? known[0] : 'mixed';
}

/** A part of the picture, cut on whole pixels; returns the bitmap and the area actually cut. */
async function cut(bitmap, area) {
  const sx = Math.round(area.x * bitmap.width);
  const sy = Math.round(area.y * bitmap.height);
  const sw = Math.round(area.w * bitmap.width);
  const sh = Math.round(area.h * bitmap.height);
  const piece = await createImageBitmap(bitmap, sx, sy, sw, sh);
  return { piece, crop: { x: sx / bitmap.width, y: sy / bitmap.height, w: sw / bitmap.width, h: sh / bitmap.height } };
}

/**
 * @param {ImageBitmap} bitmap the picture
 * @param {(picture: ImageBitmap, evenLight: boolean) => Promise<{ boxes: object[], lightMs: number }>} look
 *   the detector (engine-detr.js or engine-mediapipe.js)
 * @param {{ evenLight?: boolean, grid?: number }} [options] grid 2: whole + 4 quarters; 1: whole only
 * @returns {Promise<{ detections: object[], pictures: number, lightMs: number }>}
 */
export async function scanPicture(bitmap, look, { evenLight = false, grid = 2 } = {}) {
  const found = [];
  let lightMs = 0;
  const areas = scanAreas(grid);
  for (const area of areas) {
    if (!area) {
      const whole = await look(bitmap, evenLight);
      lightMs += whole.lightMs;
      found.push(...whole.boxes);
      continue;
    }
    const { piece, crop } = await cut(bitmap, area);
    try {
      const part = await look(piece, evenLight);
      lightMs += part.lightMs;
      found.push(...mapCropDetections(part.boxes, crop));
    } finally {
      piece.close();
    }
  }
  return { detections: dropLookalikes(mergeDetections(found)), pictures: areas.length, lightMs };
}
