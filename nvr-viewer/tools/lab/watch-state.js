// What the watch station should be doing, kept in <findings>/watch.json so it carries on after the
// lab server restarts: which cameras (at most 6), whether to record them and whether to run the
// lab on them. Also the checks for what the findings page sends to /lab-watch/.
import { readFile, rename, writeFile } from 'node:fs/promises';
import { badRequest, cameraKey, number, text } from './findings-validate.js';

export const MAX_CAMERAS = 6;
export const STREAMS = Object.freeze(['main', 'sub']);
// degraded: the lab runs but its AI is not answering as it should (the message says how);
// stalled: the picture has stood still for a few seconds.
export const STATES = Object.freeze(['starting', 'running', 'degraded', 'stalled', 'no-runner', 'no-video', 'error']);
const NVR_ID = /^[a-f0-9]{8}$/;
const STREAM_ID = /^\d{3,5}$/;
const MAX_CAMERA_NAME = 80;
const MAX_STATS_JSON = 4096;
const MAX_MESSAGE = 200;

export const emptyWatch = () => Object.freeze({ cameras: Object.freeze([]), record: false, lab: false, stream: 'main' });

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** "main" (full size, needed for faces) unless "sub" (small) is asked for. */
function parseStream(v, fallback) {
  const stream = v ?? fallback;
  if (!STREAMS.includes(stream)) throw badRequest('stream must be "main" or "sub"');
  return stream;
}

/** One camera: { nvrId, cameraNo, name?, stream?, streams? { main, sub } }, as a new frozen object. */
export function parseCamera(v, defaultStream = 'main') {
  if (!isObject(v)) throw badRequest('Each camera must be { nvrId, cameraNo }');
  if (typeof v.nvrId !== 'string' || !NVR_ID.test(v.nvrId)) throw badRequest('nvrId must be 8 hex characters');
  const cameraNo = number(v.cameraNo, 'cameraNo', 1, 999, { integer: true });
  const streams = isObject(v.streams) ? Object.fromEntries(STREAMS.filter((s) => STREAM_ID.test(String(v.streams[s] ?? ''))).map((s) => [s, String(v.streams[s])])) : {};
  return Object.freeze({
    nvrId: v.nvrId, cameraNo, name: text(v.name, 'name', MAX_CAMERA_NAME, { optional: true }),
    stream: parseStream(v.stream, defaultStream), streams: Object.freeze(streams),
  });
}

export const keyOf = (c) => `${c.nvrId}:${c.cameraNo}`;

function parseCameras(list, defaultStream) {
  if (!Array.isArray(list)) throw badRequest('cameras must be a list');
  if (list.length > MAX_CAMERAS) throw badRequest(`At most ${MAX_CAMERAS} cameras at a time`);
  const cameras = list.map((c) => parseCamera(c, defaultStream));
  const unique = [...new Map(cameras.map((c) => [keyOf(c), c])).values()];
  return Object.freeze(unique);
}

const flag = (v, field, fallback) => {
  if (v === undefined) return fallback;
  if (typeof v !== 'boolean') throw badRequest(`${field} must be true or false`);
  return v;
};

/**
 * POST /lab-watch/start — { cameras, record?, lab?, stream? }: the whole new set of cameras to watch.
 * Each camera may say its own stream; `stream` (default "main") is for those that do not.
 */
export function parseStart(body) {
  if (!isObject(body)) throw badRequest('Send a JSON object');
  const stream = parseStream(body.stream, 'main');
  const record = flag(body.record, 'record', true);
  const lab = flag(body.lab, 'lab', true);
  if (!record && !lab) throw badRequest('Choose recording, the lab, or both');
  const cameras = parseCameras(body.cameras, stream);
  if (!cameras.length) throw badRequest('Choose at least one camera');
  return Object.freeze({ cameras, record, lab, stream });
}

/** POST /lab-watch/stop — { cameras: [...] } or { cameras: "all" }: the camera keys to stop, or "all". */
export function parseStop(body) {
  if (!isObject(body)) throw badRequest('Send a JSON object');
  if (body.cameras === 'all') return 'all';
  if (!Array.isArray(body.cameras) || body.cameras.length > 64) throw badRequest('cameras must be a list or "all"');
  return Object.freeze(body.cameras.map((c) => keyOf(parseCamera(c))));
}

/** POST /lab-watch/heartbeat — { camera, state, message?, stats? } from the watch page. */
export function parseHeartbeat(body) {
  if (!isObject(body)) throw badRequest('Send a JSON object');
  if (!STATES.includes(body.state)) throw badRequest(`state must be one of ${STATES.join(', ')}`);
  const stats = body.stats === undefined || body.stats === null ? null : body.stats;
  if (stats !== null && !isObject(stats)) throw badRequest('stats must be an object');
  if (stats && JSON.stringify(stats).length > MAX_STATS_JSON) throw badRequest('stats is too large');
  return Object.freeze({
    camera: cameraKey(body.camera),
    state: body.state,
    message: text(body.message, 'message', MAX_MESSAGE, { optional: true }),
    stats,
  });
}

/** The watch state from watch.json; the empty state when the file is missing or not usable. */
export async function loadWatch(file) {
  let raw;
  try {
    raw = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return emptyWatch();
  }
  try {
    if (!raw?.cameras?.length) return emptyWatch();
    return parseStart(raw);
  } catch {
    return emptyWatch();
  }
}

/** Writes watch.json whole (to a temporary file first, so a crash never leaves half a file). */
export async function saveWatch(file, state) {
  const body = JSON.stringify({ ...state, savedAt: new Date().toISOString() }, null, 2);
  await writeFile(`${file}.tmp`, body);
  await rename(`${file}.tmp`, file);
}
