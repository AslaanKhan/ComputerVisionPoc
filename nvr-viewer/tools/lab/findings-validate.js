// Checks for what the lab sends to /lab-findings/: every field is typed, sized and range-checked
// before it reaches the database. Each parser returns a new frozen object or throws a 400 error.
export const EMBEDDING_LENGTH = 128;
export const MAX_THUMB_BYTES = 300 * 1024;
export const MAX_TIMELINE = 500;
export const DEFAULT_TIMELINE = 100;
export const CAMERA_KEY = /^[a-f0-9]{8}:\d{1,3}$/;
export const GROUP_ID = /^g_[a-f0-9]{12}$/;
export const PERSON_ID = /^[1-9]\d{0,8}$/;
export const ROW_ID = /^[1-9]\d{0,12}$/; // face samples and sightings
const MAX_ROW_ID = 9_999_999_999_999;

const MAX_NAME = 60;
const MAX_LABEL = 40;
const MAX_CAMERA_NAME = 80;
const MAX_COLORS_JSON = 1024;
const MAX_EMBEDDING_VALUE = 1e6;
const MAX_TRACK_ID = 2 ** 31 - 1;
const MAX_SIZE_PX = 8192;
const MAX_SHARPNESS = 1e9;
const MIN_TIME = 1_000_000_000_000; // 2001: anything earlier is not a millisecond time
export const MAX_TIME = 10_000_000_000_000;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const JPEG_DATA_URL = /^data:image\/jpeg;base64,/;
const CONTROL = /[\u0000-\u001f\u007f]/;

export const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isMissing = (v) => v === undefined || v === null || v === '';

/** Trimmed text without control characters, at most `max` long; null when optional and missing. */
export function text(v, field, max, { optional = false } = {}) {
  if (isMissing(v)) {
    if (optional) return null;
    throw badRequest(`${field} is required`);
  }
  if (typeof v !== 'string') throw badRequest(`${field} must be text`);
  const t = v.trim();
  if (!t) throw badRequest(`${field} is empty`);
  if (t.length > max) throw badRequest(`${field} is longer than ${max} characters`);
  if (CONTROL.test(t)) throw badRequest(`${field} has control characters`);
  return t;
}

/** A finite number in [min, max]; whole when `integer`; null when optional and missing. */
export function number(v, field, min, max, { integer = false, optional = false } = {}) {
  if (v === undefined || v === null) {
    if (optional) return null;
    throw badRequest(`${field} is required`);
  }
  if (typeof v !== 'number' || !Number.isFinite(v)) throw badRequest(`${field} must be a number`);
  if (integer && !Number.isInteger(v)) throw badRequest(`${field} must be a whole number`);
  if (v < min || v > max) throw badRequest(`${field} must be between ${min} and ${max}`);
  return v;
}

const time = (v, field) => number(v, field, MIN_TIME, MAX_TIME, { integer: true });

export function cameraKey(v, field = 'camera') {
  if (typeof v !== 'string' || !CAMERA_KEY.test(v)) throw badRequest(`${field} must look like "1a2b3c4d:12"`);
  return v;
}

export function groupId(v, { optional = false, field = 'groupId' } = {}) {
  if (isMissing(v) && optional) return null;
  if (typeof v !== 'string' || !GROUP_ID.test(v)) throw badRequest(`${field} is not a face group id`);
  return v;
}

export function personId(v, { optional = false } = {}) {
  if (v === null && optional) return null;
  const s = typeof v === 'number' ? String(v) : v;
  if (typeof s !== 'string' || !PERSON_ID.test(s)) throw badRequest('personId is not a person id');
  return Number(s);
}

/** Exactly 128 finite numbers, as the bytes of a Float32Array (the BLOB stored). */
export function embedding(v) {
  if (!Array.isArray(v) || v.length !== EMBEDDING_LENGTH) throw badRequest(`embedding must be ${EMBEDDING_LENGTH} numbers`);
  if (!v.every((x) => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= MAX_EMBEDDING_VALUE)) {
    throw badRequest('embedding must hold only finite numbers');
  }
  return Buffer.from(Float32Array.from(v).buffer);
}

/** A base64 JPEG (optionally a data: URL) of at most 300 KB, as bytes; null when missing. */
export function thumb(v) {
  if (isMissing(v)) return null;
  if (typeof v !== 'string') throw badRequest('thumb must be base64 text');
  const b64 = v.replace(JPEG_DATA_URL, '');
  if (b64.length > Math.ceil(MAX_THUMB_BYTES / 3) * 4) throw badRequest('thumb is larger than 300 KB');
  if (!BASE64.test(b64) || b64.length % 4 !== 0) throw badRequest('thumb is not base64');
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.length > MAX_THUMB_BYTES) throw badRequest('thumb is larger than 300 KB');
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw badRequest('thumb is not a JPEG picture');
  return bytes;
}

/** Five [x, y] face landmarks, each in 0..1 of the face box (a little outside allowed), as JSON text; null when missing. */
export function landmarks(v) {
  if (v === undefined || v === null) return null;
  const ok = Array.isArray(v) && v.length === 5 && v.every((p) => Array.isArray(p) && p.length === 2
    && p.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= -1 && n <= 2));
  if (!ok) throw badRequest('landmarks must be 5 [x, y] points inside the face box');
  return JSON.stringify(v.map((p) => p.map((n) => Math.round(n * 1e4) / 1e4)));
}

/** A face sample or sighting id (a whole number from 1); null when optional and null. */
export function rowId(v, field, { optional = false } = {}) {
  if (v === null && optional) return null;
  const s = typeof v === 'number' ? String(v) : v;
  if (typeof s !== 'string' || !ROW_ID.test(s) || Number(s) > MAX_ROW_ID) throw badRequest(`${field} is not a picture id`);
  return Number(s);
}

/** { x, y, w, h } each 0..1, kept as JSON text. */
export function box(v) {
  if (!isObject(v)) throw badRequest('box must be { x, y, w, h }');
  const parts = ['x', 'y', 'w', 'h'].map((k) => number(v[k], `box.${k}`, 0, 1));
  return JSON.stringify({ x: parts[0], y: parts[1], w: parts[2], h: parts[3] });
}

/** Clothing colours (any small JSON array or object), kept as JSON text; null when missing. */
export function colors(v) {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'object') throw badRequest('colors must be a list or an object');
  const json = JSON.stringify(v);
  if (json.length > MAX_COLORS_JSON) throw badRequest(`colors is larger than ${MAX_COLORS_JSON} characters`);
  return json;
}

export const MAX_PICTURES = 5;
const PICTURE_ANGLES = Object.freeze(['front', 'left', 'right', 'up', 'down']);

/**
 * A sighting's best pictures: [{ at, sharpness?, heightPx?, angle?, main?, thumb? }], at most five,
 * different times. A picture without a thumb is one sent before (kept as it is). Null when missing.
 */
export function pictures(v) {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.length > MAX_PICTURES) throw badRequest(`pictures must be a list of at most ${MAX_PICTURES}`);
  const list = v.map((p, i) => {
    if (!isObject(p)) throw badRequest(`pictures[${i}] must be an object`);
    if (p.angle !== undefined && p.angle !== null && !PICTURE_ANGLES.includes(p.angle)) throw badRequest(`pictures[${i}].angle is not an angle`);
    if (p.main !== undefined && typeof p.main !== 'boolean') throw badRequest(`pictures[${i}].main must be true or false`);
    return Object.freeze({
      at: time(p.at, `pictures[${i}].at`),
      sharpness: number(p.sharpness, `pictures[${i}].sharpness`, 0, MAX_SHARPNESS, { optional: true }),
      heightPx: number(p.heightPx, `pictures[${i}].heightPx`, 1, MAX_SIZE_PX, { integer: true, optional: true }),
      angle: p.angle ?? null,
      main: p.main === true,
      thumb: thumb(p.thumb),
    });
  });
  if (new Set(list.map((p) => p.at)).size !== list.length) throw badRequest('pictures must have different times');
  return Object.freeze(list);
}

const requireObject = (body) => {
  if (!isObject(body)) throw badRequest('Send a JSON object');
  return body;
};

/** POST /lab-findings/faces */
export function parseFace(body) {
  const b = requireObject(body);
  return Object.freeze({
    groupId: groupId(b.groupId, { optional: true }),
    label: text(b.label, 'label', MAX_LABEL, { optional: true }),
    camera: cameraKey(b.camera),
    cameraName: text(b.cameraName, 'cameraName', MAX_CAMERA_NAME, { optional: true }),
    trackId: number(b.trackId, 'trackId', 0, MAX_TRACK_ID, { integer: true, optional: true }),
    seenAt: time(b.seenAt, 'seenAt'),
    sizePx: number(b.sizePx, 'sizePx', 1, MAX_SIZE_PX, { integer: true }),
    score: number(b.score, 'score', 0, 1),
    sharpness: number(b.sharpness, 'sharpness', 0, MAX_SHARPNESS),
    embedding: embedding(b.embedding),
    thumb: thumb(b.thumb),
    landmarks: landmarks(b.landmarks),
  });
}

/** POST /lab-findings/sightings */
export function parseSighting(body) {
  const b = requireObject(body);
  const firstAt = time(b.firstAt, 'firstAt');
  const lastAt = time(b.lastAt ?? b.firstAt, 'lastAt');
  if (lastAt < firstAt) throw badRequest('lastAt is before firstAt');
  return Object.freeze({
    camera: cameraKey(b.camera),
    cameraName: text(b.cameraName, 'cameraName', MAX_CAMERA_NAME, { optional: true }),
    trackId: number(b.trackId, 'trackId', 0, MAX_TRACK_ID, { integer: true }),
    label: text(b.label, 'label', MAX_LABEL),
    firstAt,
    lastAt,
    score: number(b.score, 'score', 0, 1),
    box: box(b.box),
    colors: colors(b.colors),
    faceGroupId: groupId(b.faceGroupId, { optional: true, field: 'faceGroupId' }),
    thumb: thumb(b.thumb),
    pictures: pictures(b.pictures),
  });
}

const cover = (b) => Object.freeze({ coverSampleId: rowId(b.coverSampleId, 'coverSampleId', { optional: true }) });

/** PUT /lab-findings/groups/:id — { name }, { personId } (null to detach) or { coverSampleId } (null: the best picture). */
export function parseGroupUpdate(body) {
  const b = requireObject(body);
  if ('name' in b) return Object.freeze({ name: text(b.name, 'name', MAX_NAME) });
  if ('personId' in b) return Object.freeze({ personId: personId(b.personId, { optional: true }) });
  if ('coverSampleId' in b) return cover(b);
  throw badRequest('Send { name }, { personId } or { coverSampleId }');
}

/** PUT /lab-findings/people/:id — { name } or { coverSampleId } (null: the best picture). */
export function parsePersonUpdate(body) {
  const b = requireObject(body);
  if ('coverSampleId' in b && !('name' in b)) return cover(b);
  return Object.freeze({ name: text(b.name, 'name', MAX_NAME) });
}

/** PUT /lab-findings/samples/:id — { groupId } (null: a new face group of its own). */
export function parseSampleMove(body) {
  const b = requireObject(body);
  if (!('groupId' in b)) throw badRequest('Send { groupId } (null for a new face)');
  return Object.freeze({ groupId: b.groupId === null ? null : groupId(b.groupId) });
}

/** PUT /lab-findings/sightings/:id — { faceGroupId } (null: not linked to any face). */
export function parseSightingUpdate(body) {
  const b = requireObject(body);
  if (!('faceGroupId' in b)) throw badRequest('Send { faceGroupId } (null for no face)');
  return Object.freeze({ faceGroupId: b.faceGroupId === null ? null : groupId(b.faceGroupId, { field: 'faceGroupId' }) });
}

const queryNumber = (params, key, min, max) => {
  const raw = params.get(key);
  if (raw === null || raw === '') return null;
  if (!/^\d{1,16}$/.test(raw)) throw badRequest(`${key} must be a whole number`);
  return number(Number(raw), key, min, max, { integer: true });
};

/** GET /lab-findings/timeline?from=&to=&camera=&group=&person=&limit=&offset= */
export function parseTimelineQuery(params) {
  const camera = params.get('camera');
  const group = params.get('group');
  const person = params.get('person');
  return Object.freeze({
    from: queryNumber(params, 'from', 0, MAX_TIME),
    to: queryNumber(params, 'to', 0, MAX_TIME),
    camera: camera ? cameraKey(camera) : null,
    group: group ? groupId(group, { field: 'group' }) : null,
    person: person ? personId(person) : null,
    limit: queryNumber(params, 'limit', 1, MAX_TIMELINE) ?? DEFAULT_TIMELINE,
    offset: queryNumber(params, 'offset', 0, 1_000_000) ?? 0,
  });
}
