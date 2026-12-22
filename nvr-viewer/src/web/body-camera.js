// The camera a POST body names, for the routes that judge access on it (user-management spec §9.1).
// Each entry pairs the route handler's own body parser with where the camera is in what it parses.
// The access resolver (resolvers.js cameraFromBody) and the handler read the body through the same
// parser (http-utils readParsed shares one answer per request), so the camera that is judged is the
// camera that is acted on. Each parser also refuses a body that names a camera or recorder in any
// field but its own, so no field the handler ignores can steer the judgement. Where the recorder is
// in the path, the path recorder is the only one: a body can't name another.
import { validatePlaybackRequest } from '../recordings/validate.js';
import { validateExportRequest } from '../clips/clip-sources.js';
import { validateLiveReport } from '../media/live-stats.js';
import { validatePresence } from '../media/rtc-presence.js';
import { validateNewBookmark } from '../bookmarks/validate.js';

const STREAM_ID_RE = /^\d{3,5}$/;
const STREAM_NAME_RE = /^nvr_(?<id>[a-f0-9]{8})_(?<streamId>\d{3,5})$/;
/** Body fields that name a camera or a recorder somewhere in the app. */
const CAMERA_FIELDS = Object.freeze(['camera', 'cameraNo', 'stream', 'streamId', 'nvrId', 'recorderId']);

/** The camera of a stream id: camera * 100 + stream type (101 = camera 1, main); NaN for anything else. */
export const cameraOfStream = (streamId) => (STREAM_ID_RE.test(String(streamId ?? '')) ? Math.floor(Number(streamId) / 100) : NaN);

/**
 * The parser, refusing a body that also names a camera or recorder in a field other than `own`.
 * @template T @param {(body: unknown) => T} parse @param {readonly string[]} own
 * @returns {(body: unknown) => T | { error: string }}
 */
function onlyOwnFields(parse, own) {
  const stray = CAMERA_FIELDS.filter((k) => !own.includes(k));
  const error = `Name the camera only as ${own.join(' and ')}.`;
  return (body) => (body && typeof body === 'object' && stray.some((k) => Object.hasOwn(body, k)) ? { error } : parse(body));
}

/**
 * POST /nvrs/:id/clips body: { streamId } (camera * 100 + stream type).
 * @param {unknown} body @returns {{ value?: { streamId: string }, error?: string }}
 */
export function validateLiveClipRequest(body) {
  const streamId = typeof body?.streamId === 'boolean' ? '' : String(body?.streamId ?? '');
  return STREAM_ID_RE.test(streamId) ? { value: Object.freeze({ streamId }) } : { error: 'Choose a camera stream.' };
}

/**
 * @typedef {{ recorderId: string, cameraNo: number }} BodyCameraPlace
 * @typedef {{ parse: (body: unknown) => object, locate: (value: object, params: Record<string, string>) => BodyCameraPlace|null }} BodyCamera
 */

const underPath = (cameraOf) => (value, params) => ({ recorderId: params.id, cameraNo: cameraOf(value) });
const fromStreamName = (value) => {
  const named = STREAM_NAME_RE.exec(String(value.stream ?? ''))?.groups;
  return named ? { recorderId: named.id, cameraNo: cameraOfStream(named.streamId) } : null;
};

/** @type {Readonly<Record<string, Readonly<BodyCamera>>>} Every route that judges access on a camera in its body. */
export const BODY_CAMERA = Object.freeze({
  /** POST /api/nvrs/:id/playback { camera, start[, quality] } */
  playback: Object.freeze({ parse: onlyOwnFields(validatePlaybackRequest, ['camera']), locate: underPath((v) => v.cameraNo) }),
  /** POST /api/nvrs/:id/exports { camera, start, end } */
  export: Object.freeze({ parse: onlyOwnFields(validateExportRequest, ['camera']), locate: underPath((v) => v.cameraNo) }),
  /** POST /api/nvrs/:id/clips { streamId } */
  liveClip: Object.freeze({ parse: onlyOwnFields(validateLiveClipRequest, ['streamId']), locate: underPath((v) => cameraOfStream(v.streamId)) }),
  /** POST /api/live-stats { stream, firstFrameMs?, bufferMs? } */
  liveReport: Object.freeze({ parse: onlyOwnFields(validateLiveReport, ['stream']), locate: fromStreamName }),
  /** POST /api/live-presence { stream, viewer, watching } */
  presence: Object.freeze({ parse: onlyOwnFields(validatePresence, ['stream']), locate: fromStreamName }),
  /** POST /api/bookmarks { nvrId, cameraNo, start, end?, note? } (a strict schema: no other field passes) */
  bookmark: Object.freeze({ parse: validateNewBookmark, locate: (v) => ({ recorderId: v.nvrId, cameraNo: v.cameraNo }) }),
});

/**
 * The parsed value of a parser's answer, or null when it refused the body. Parsers answer
 * { value } / { error } or, with a zod schema, { ok, value } / { ok: false, errors }.
 * @param {{ value?: unknown, error?: string, ok?: boolean }|null|undefined} parsed
 */
export const parsedValue = (parsed) => (parsed && !parsed.error && parsed.ok !== false && parsed.value ? parsed.value : null);
