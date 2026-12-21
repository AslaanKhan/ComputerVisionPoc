// Checks for what the lab sends to /lab-findings/frames/ (the "keep every frame" test). Every field is
// typed and range-checked; each parser returns a new frozen object or throws a 400 error.
import { badRequest, box, cameraKey, MAX_TIME, number, text } from './findings-validate.js';

export const MAX_MINUTES = 60;
export const DEFAULT_MINUTES = 15;
export const MAX_CROPS_PER_BATCH = 200;
export const MAX_CROP_BYTES = 64 * 1024;
export const MAX_PICKS_PER_BATCH = 400;
export const PICK_KINDS = Object.freeze(['face', 'face-now', 'look', 'picture']);
const SOURCES = Object.freeze(['panel', 'watch', 'replay']);
const MAX_TRACK_ID = 2 ** 31 - 1;
const MAX_SEQ = 2 ** 40;
const MIN_TIME = 1_000_000_000_000;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const requireObject = (body) => {
  if (!isObject(body)) throw badRequest('Send a JSON object');
  return body;
};
const trackId = (v, field) => number(v, field, 0, MAX_TRACK_ID, { integer: true });
const seq = (v, field) => number(v, field, 1, MAX_SEQ, { integer: true });

/** POST frames/sessions — { camera, cameraName?, source, minutes? } */
export function parseSessionStart(body) {
  const b = requireObject(body);
  if (!SOURCES.includes(b.source)) throw badRequest(`source must be one of ${SOURCES.join(', ')}`);
  return Object.freeze({
    camera: cameraKey(b.camera),
    cameraName: text(b.cameraName, 'cameraName', 80, { optional: true }),
    source: b.source,
    minutes: number(b.minutes, 'minutes', 1, MAX_MINUTES, { integer: true, optional: true }) ?? DEFAULT_MINUTES,
  });
}

/** A base64 JPEG of at most 64 KB, as bytes. */
function jpeg(v, field) {
  if (typeof v !== 'string' || !v) throw badRequest(`${field} must be base64 text`);
  if (v.length > Math.ceil(MAX_CROP_BYTES / 3) * 4 || !BASE64.test(v) || v.length % 4 !== 0) throw badRequest(`${field} is not a base64 JPEG of at most 64 KB`);
  const bytes = Buffer.from(v, 'base64');
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw badRequest(`${field} is not a JPEG picture`);
  return bytes;
}

/** A box that may stick out of the picture a little (a person's box moved on by their speed), clamped to 0..1. */
function looseBox(v, field) {
  if (!isObject(v)) throw badRequest(`${field} must be { x, y, w, h }`);
  const c = (k) => Math.min(1, Math.max(0, number(v[k], `${field}.${k}`, -1, 2)));
  return box({ x: c('x'), y: c('y'), w: c('w'), h: c('h') });
}

/** POST frames/sessions/:id/crops — { crops: [{ trackId, seq, at, firstAt?, sharpness, box, jpeg }], picks: [{ trackId, seq, kind }] } */
export function parseBatch(body) {
  const b = requireObject(body);
  const crops = b.crops ?? [];
  const picks = b.picks ?? [];
  if (!Array.isArray(crops) || crops.length > MAX_CROPS_PER_BATCH) throw badRequest(`crops must be a list of at most ${MAX_CROPS_PER_BATCH}`);
  if (!Array.isArray(picks) || picks.length > MAX_PICKS_PER_BATCH) throw badRequest(`picks must be a list of at most ${MAX_PICKS_PER_BATCH}`);
  return Object.freeze({
    crops: Object.freeze(crops.map((c, i) => {
      if (!isObject(c)) throw badRequest(`crops[${i}] must be an object`);
      const f = `crops[${i}]`;
      return Object.freeze({
        trackId: trackId(c.trackId, `${f}.trackId`),
        seq: seq(c.seq, `${f}.seq`),
        at: number(c.at, `${f}.at`, MIN_TIME, MAX_TIME, { integer: true }),
        firstAt: number(c.firstAt, `${f}.firstAt`, MIN_TIME, MAX_TIME, { integer: true, optional: true }),
        sharpness: number(c.sharpness, `${f}.sharpness`, 0, 1e6),
        box: looseBox(c.box, `${f}.box`),
        jpeg: jpeg(c.jpeg, `${f}.jpeg`),
      });
    })),
    picks: Object.freeze(picks.map((p, i) => {
      if (!isObject(p)) throw badRequest(`picks[${i}] must be an object`);
      if (!PICK_KINDS.includes(p.kind)) throw badRequest(`picks[${i}].kind must be one of ${PICK_KINDS.join(', ')}`);
      return Object.freeze({ trackId: trackId(p.trackId, `picks[${i}].trackId`), seq: seq(p.seq, `picks[${i}].seq`), kind: p.kind });
    })),
  });
}

/** POST frames/sessions/:id/stop — { dropped? } */
export function parseStop(body) {
  const b = requireObject(body ?? {});
  return Object.freeze({ dropped: number(b.dropped, 'dropped', 0, 1e9, { integer: true, optional: true }) ?? 0 });
}

/** PUT frames/wanted — { camera, on, minutes? }: the Watch cameras switch for one camera. */
export function parseWanted(body) {
  const b = requireObject(body);
  if (typeof b.on !== 'boolean') throw badRequest('on must be true or false');
  return Object.freeze({
    camera: cameraKey(b.camera),
    on: b.on,
    minutes: number(b.minutes, 'minutes', 1, MAX_MINUTES, { integer: true, optional: true }) ?? DEFAULT_MINUTES,
  });
}
