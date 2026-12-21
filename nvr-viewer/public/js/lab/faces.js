// Faces for the Motion lab, as plain arithmetic (testable without a browser):
// - YuNet (OpenCV Zoo, MIT) finds faces and 5 landmarks in a 640 × 640 picture;
// - each face is turned upright and scaled to 112 × 112 by matching its landmarks to a standard face;
// - SFace (OpenCV Zoo, Apache-2.0) turns that into 128 numbers; two faces of one person give numbers
//   pointing the same way (cosine similarity ≥ 0.363, OpenCV's own threshold).
// Grouping faces by person is face-book.js.

import { expandRect } from './objects.js';

export const YUNET_SIZE = 640;
export const SFACE_SIZE = 112;
export const SAME_PERSON = 0.363;
const STRIDES = [8, 16, 32];
const NMS_OVERLAP = 0.3;
const MAX_FACES = 50;
// Where faces are looked for. The whole 1920-wide frame squeezed into YuNet's 640 makes faces about
// 20 px, where it mistakes shirts and the camera's date text for faces; close-ups keep them full size.
const FACE_AREA_MARGIN = 0.4; // a close-up shows this much more on each side of a moving area (the head)
const FACE_AREA_MIN_SHARE = 0.15; // and at least this much of the frame's width and height
const MAX_FACE_AREAS = 2;
const SAME_AREA = 0.8; // a close-up mostly inside one already chosen adds nothing
// A person's head and shoulders: the top of their box, a little wider, about square. Cut from the
// full-size video and enlarged into YuNet's 640, a 36 px face arrives at 100+ px instead of 12.
const HEAD_SHARE = 0.4; // of the person's height
const HEAD_WIDEN = 1.3; // of the person's width
const HEAD_ABOVE = 0.1; // of the cut's side, above the box (a head cut by the box top)
const MIN_HEAD_PX = 48;
// A face's landmarks must sit like a face's: eyes side by side, the nose below them, the mouth below that.
const EYES_OF_WIDTH = [0.2, 0.8]; // eye distance, as a share of the box width
const MOUTH_OF_EYES = [0.5, 2.2]; // eyes-to-mouth drop, in eye distances (about 1.16 on a front view)

/** Where the eyes, nose tip and mouth corners sit on a standard upright 112 × 112 face. */
export const ALIGN_TEMPLATE = Object.freeze([
  [38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041],
]);

/** RGBA pixels (size × size) to YuNet's input: blue, green, red planes, 0..255, as OpenCV feeds it. */
export function toYunetInput(rgba, size = YUNET_SIZE, out = new Float32Array(3 * size * size)) {
  const plane = size * size;
  for (let i = 0, p = 0; i < plane; i += 1, p += 4) {
    out[i] = rgba[p + 2];
    out[plane + i] = rgba[p + 1];
    out[2 * plane + i] = rgba[p];
  }
  return out;
}

/** RGBA pixels (112 × 112) to SFace's input: red, green, blue planes, 0..255. */
export function toSfaceInput(rgba, out = new Float32Array(3 * SFACE_SIZE * SFACE_SIZE)) {
  const plane = SFACE_SIZE * SFACE_SIZE;
  for (let i = 0, p = 0; i < plane; i += 1, p += 4) {
    out[i] = rgba[p];
    out[plane + i] = rgba[p + 1];
    out[2 * plane + i] = rgba[p + 2];
  }
  return out;
}

const clamp01 = (v) => Math.min(1, Math.max(0, v));

function iou(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  return (w * h) / (a.w * a.h + b.w * b.h - w * h);
}

/** Keeps the surest of overlapping faces. */
export function suppress(faces, overlap = NMS_OVERLAP) {
  const kept = [];
  for (const f of [...faces].sort((a, b) => b.score - a.score)) {
    if (kept.length >= MAX_FACES) break;
    if (!kept.some((k) => iou(k, f) > overlap)) kept.push(f);
  }
  return kept;
}

/**
 * YuNet's outputs to faces, in pixels of its input.
 * @param {Record<string, Float32Array>} out cls_8 … kps_32 (OpenCV's names)
 * @returns {Array<{ x: number, y: number, w: number, h: number, score: number, landmarks: number[][] }>}
 */
export function decodeYunet(out, { size = YUNET_SIZE, minScore = 0.6 } = {}) {
  const faces = [];
  for (const s of STRIDES) {
    const cols = size / s;
    const rows = size / s;
    const cls = out[`cls_${s}`];
    const obj = out[`obj_${s}`];
    const bbox = out[`bbox_${s}`];
    const kps = out[`kps_${s}`];
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        const i = r * cols + c;
        const score = Math.sqrt(clamp01(cls[i]) * clamp01(obj[i]));
        if (score < minScore) continue;
        const cx = (c + bbox[i * 4]) * s;
        const cy = (r + bbox[i * 4 + 1]) * s;
        const w = Math.exp(bbox[i * 4 + 2]) * s;
        const h = Math.exp(bbox[i * 4 + 3]) * s;
        const landmarks = [0, 1, 2, 3, 4].map((n) => [(kps[i * 10 + 2 * n] + c) * s, (kps[i * 10 + 2 * n + 1] + r) * s]);
        faces.push({ x: cx - w / 2, y: cy - h / 2, w, h, score, landmarks });
      }
    }
  }
  return suppress(faces);
}

const insideShare = (inner, outer) => {
  const w = Math.min(inner.x + inner.w, outer.x + outer.w) - Math.max(inner.x, outer.x);
  const h = Math.min(inner.y + inner.h, outer.y + outer.h) - Math.max(inner.y, outer.y);
  return w > 0 && h > 0 ? (w * h) / (inner.w * inner.h) : 0;
};

/**
 * The close-ups to look for faces in (0..1 of the frame): around the biggest moving areas, skipping
 * one that a close-up already chosen mostly covers.
 * @param {Array<{ id: number, x: number, y: number, w: number, h: number, missed?: number }>} areas moving areas
 * @returns {Array<{ id: number, crop: object }>}
 */
export function faceAreas(areas, max = MAX_FACE_AREAS) {
  const chosen = [];
  for (const a of [...areas].filter((t) => !t.missed).sort((p, q) => q.w * q.h - p.w * p.h)) {
    if (chosen.length >= max) break;
    const crop = expandRect(a, FACE_AREA_MARGIN, FACE_AREA_MIN_SHARE);
    if (!chosen.some((c) => insideShare(crop, c.crop) >= SAME_AREA)) chosen.push({ id: a.id, crop });
  }
  return chosen;
}

/**
 * A person's head-and-shoulders close-up (0..1 of the frame), about square in pixels.
 * @param {{ x: number, y: number, w: number, h: number }} person box, 0..1
 * @param {number} frameWidth pixels
 * @param {number} frameHeight pixels
 */
export function headArea(person, frameWidth, frameHeight) {
  const pw = person.w * frameWidth;
  const ph = person.h * frameHeight;
  const side = Math.min(frameWidth, frameHeight, Math.max(MIN_HEAD_PX, pw * HEAD_WIDEN, ph * HEAD_SHARE));
  const cx = (person.x + person.w / 2) * frameWidth;
  const left = Math.min(frameWidth - side, Math.max(0, cx - side / 2));
  const top = Math.min(frameHeight - side, Math.max(0, person.y * frameHeight - side * HEAD_ABOVE));
  return { x: left / frameWidth, y: top / frameHeight, w: side / frameWidth, h: side / frameHeight };
}

/**
 * Which people to look at for faces next: never-looked first, then the longest since their last look.
 * @param {Array<{ key: string }>} people each with a lasting key (a moving area's number, or a room item)
 * @param {ReadonlyMap<string, number>} lastLook key → time of its last face look
 */
export function pickPeople(people, lastLook, count = MAX_FACE_AREAS) {
  return [...people]
    .sort((a, b) => (lastLook.get(a.key) ?? -Infinity) - (lastLook.get(b.key) ?? -Infinity))
    .slice(0, count);
}

/** Why no face has been read yet, from the counts of what the looks found. */
export function facesWhy({ looks = 0, seen = 0, small = 0, turned = 0, unsure = 0 }) {
  if (!looks) return 'No faces read yet.';
  if (!seen) return `No faces seen yet (${looks} ${looks === 1 ? 'look' : 'looks'}).`;
  const parts = [[small, 'too small'], [turned, 'turned away or not a face'], [unsure, 'not clear or sure enough to start a person']]
    .filter(([n]) => n).map(([n, why]) => `${n} ${why}`);
  return `No faces read yet: ${seen} seen${parts.length ? ` (${parts.join(', ')})` : ''}.`;
}

/** True when the five landmarks sit like a face's, at any tilt: drops shirts and text YuNet half-likes. */
export function looksLikeFace({ w, landmarks }) {
  const [eyeA, eyeB, nose, mouthA, mouthB] = landmarks;
  const ex = eyeB[0] - eyeA[0];
  const ey = eyeB[1] - eyeA[1];
  const eyes = Math.hypot(ex, ey);
  if (ex <= 0 || eyes < EYES_OF_WIDTH[0] * w || eyes > EYES_OF_WIDTH[1] * w) return false;
  // Distance below the line through the eyes (positive downwards), in eye distances.
  const mid = [(eyeA[0] + eyeB[0]) / 2, (eyeA[1] + eyeB[1]) / 2];
  const below = ([x, y]) => ((y - mid[1]) * ex - (x - mid[0]) * ey) / (eyes * eyes);
  const mouth = (below(mouthA) + below(mouthB)) / 2;
  const noseAt = below(nose);
  return mouth >= MOUTH_OF_EYES[0] && mouth <= MOUTH_OF_EYES[1] && noseAt > 0 && noseAt < mouth;
}

/**
 * A face found in a close-up (pixels of the close-up) to 0..1 of the whole frame.
 * @param {{ x: number, y: number, w: number, h: number, landmarks: number[][] }} f
 * @param {{ x: number, y: number, w: number, h: number }} crop the close-up's place in the frame, 0..1
 * @param {{ width: number, height: number }} picture the close-up's size in pixels
 */
export function faceToFrame(f, crop, picture) {
  const kx = crop.w / picture.width;
  const ky = crop.h / picture.height;
  return {
    x: crop.x + f.x * kx, y: crop.y + f.y * ky, w: f.w * kx, h: f.h * ky,
    landmarks: f.landmarks.map(([x, y]) => [crop.x + x * kx, crop.y + y * ky]),
  };
}

/**
 * The five landmarks of a found face as 0..1 of its own box (rounded), for the findings database,
 * which works out the face's angle from them. Null when the face has no usable landmarks.
 * @param {{ x: number, y: number, w: number, h: number, landmarks?: number[][] }} f in any one unit
 * @returns {number[][] | null}
 */
export function landmarksInBox(f) {
  if (!Array.isArray(f.landmarks) || f.landmarks.length !== 5 || !(f.w > 0) || !(f.h > 0)) return null;
  const round = (v) => Math.round(v * 1e4) / 1e4;
  const points = f.landmarks.map(([x, y]) => [round((x - f.x) / f.w), round((y - f.y) / f.h)]);
  return points.every((p) => p.every((v) => Number.isFinite(v) && v >= -1 && v <= 2)) ? points : null;
}

/**
 * The rotation, scale and shift that best moves `src` points onto `dst` (least squares, no mirroring).
 * Returns [a, b, tx, ty]: x' = a·x − b·y + tx, y' = b·x + a·y + ty (canvas: setTransform(a, b, −b, a, tx, ty)).
 */
export function similarityTransform(src, dst) {
  const n = src.length;
  const mean = (pts, k) => pts.reduce((t, p) => t + p[k], 0) / n;
  const [sx, sy, dx, dy] = [mean(src, 0), mean(src, 1), mean(dst, 0), mean(dst, 1)];
  let dot = 0;
  let cross = 0;
  let norm = 0;
  for (let i = 0; i < n; i += 1) {
    const px = src[i][0] - sx;
    const py = src[i][1] - sy;
    const qx = dst[i][0] - dx;
    const qy = dst[i][1] - dy;
    dot += px * qx + py * qy;
    cross += px * qy - py * qx;
    norm += px * px + py * py;
  }
  const a = norm ? dot / norm : 1;
  const b = norm ? cross / norm : 0;
  return [a, b, dx - (a * sx - b * sy), dy - (b * sx + a * sy)];
}

/** A copy scaled to length 1, so the dot product of two is their cosine similarity. */
export function normalise(v) {
  const len = Math.hypot(...v) || 1;
  return Float32Array.from(v, (x) => x / len);
}

export function cosine(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
}

/** How sharp a grey picture is: the spread of its Laplacian (edges). Blurry faces score low. */
export function sharpness(rgba, width, height) {
  const grey = (x, y) => { const p = (y * width + x) * 4; return 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]; };
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const v = grey(x - 1, y) + grey(x + 1, y) + grey(x, y - 1) + grey(x, y + 1) - 4 * grey(x, y);
      sum += v; sumSq += v * v; n += 1;
    }
  }
  return n ? sumSq / n - (sum / n) ** 2 : 0;
}
