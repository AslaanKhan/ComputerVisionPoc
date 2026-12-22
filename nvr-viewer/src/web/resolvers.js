// Resource resolvers for route access declarations (user-management spec §9.1): each turns a request
// into the ResourceRef that can() judges (src/policy/tree.js), or null when there is none (can() then
// answers NOT_FOUND, so a bad id never reveals anything). A resolver gets { params, url, req, context }.
// The legacy principal is judged without one, so access.js resolves only for real principals.
import { readParsed } from './http-utils.js';
import { cameraOfStream, parsedValue } from './body-camera.js';
import { parseClipId } from '../clips/mp4-jobs.js';
import { inReadScope } from './request-scope.js';

/** @typedef {import('../policy/tree.js').ResourceRef} ResourceRef */
/**
 * @typedef {{ params: Record<string, string>, url: URL, req: import('node:http').IncomingMessage|null,
 *   context: { snap: { org: { id: string } } } }} ResolverArg
 * @typedef {(arg: ResolverArg) => ResourceRef|null|Promise<ResourceRef|null>} Resolver
 */

const RECORDER_RE = /^[a-f0-9]{8}$/;
const MAX_CAMERA_NO = 256;

/** The active org; null without one (every resolver then names nothing, so can() answers NOT_FOUND). */
const orgOf = (context) => context.snap?.org.id ?? null;
const validCamera = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_CAMERA_NO;

/** @returns {ResourceRef|null} */
function cameraRef(context, recorderId, cameraNo) {
  if (!RECORDER_RE.test(String(recorderId ?? '')) || !validCamera(cameraNo)) return null;
  return { type: 'camera', orgId: orgOf(context), recorderId, cameraNo };
}

/** @type {Resolver} The active org itself. */
export const ORG = ({ context }) => ({ type: 'org', orgId: orgOf(context) });

/** Platform permissions are not judged on an org's resource. */
export const PLATFORM = null;

/** @param {string} name the path parameter holding the recorder id @returns {Resolver} */
export const recorderParam = (name) => ({ params, context }) => (RECORDER_RE.test(String(params[name] ?? ''))
  ? { type: 'recorder', orgId: orgOf(context), recorderId: params[name] } : null);

/** @param {string} rec @param {string} no  path parameters: recorder id, camera number @returns {Resolver} */
export const cameraParam = (rec, no) => ({ params, context }) => cameraRef(context, params[rec], Number(params[no]));

/** @param {string} rec @param {string} stream  path parameters: recorder id, stream id @returns {Resolver} */
export const cameraFromStream = (rec, stream) => ({ params, context }) => cameraRef(context, params[rec], cameraOfStream(params[stream]));

/**
 * The camera a query names, read with the route handler's own query parser (a query it refuses
 * names nothing), under the path's recorder.
 * @param {string} rec  path parameter of the recorder
 * @param {(query: URLSearchParams) => { value?: { cameraNo: number }, error?: string }} parse
 * @returns {Resolver}
 */
export const cameraFromQuery = (rec, parse) => ({ params, url, context }) => {
  const value = parsedValue(parse(url.searchParams));
  return value ? cameraRef(context, params[rec], value.cameraNo) : null;
};

/**
 * The camera a JSON body names, read with the route handler's own parser (body-camera.js), whose
 * answer the handler shares (http-utils readParsed). A body the parser refuses names nothing.
 * @param {import('./body-camera.js').BodyCamera} spec  an entry of BODY_CAMERA
 * @returns {Resolver & { bodyCamera: import('./body-camera.js').BodyCamera }}
 */
export const cameraFromBody = (spec) => Object.assign(async ({ params, req, context }) => {
  const value = parsedValue(await readParsed(req, spec.parse));
  const place = value ? spec.locate(value, params) : null;
  return place ? cameraRef(context, place.recorderId, place.cameraNo) : null;
}, { bodyCamera: spec });

/** @param {string} name path parameter of a saved video's id @returns {Resolver} Its recorder's camera. */
export const clipParam = (name) => ({ params, context }) => {
  const clip = parseClipId(params[name]);
  if (!clip) return null;
  return cameraRef(context, clip.nvrId, clip.kind === 'live' ? cameraOfStream(clip.source) : clip.source);
};

/**
 * @param {string} name path parameter of a saved video's id
 * @returns {Resolver} The video itself: a leaf under its camera (policy/tree.js). Rights on the camera or above
 *   reach it; a clip guest link reaches only its own clip.
 */
export const clipItemParam = (name) => (arg) => {
  const camera = clipParam(name)(arg);
  return camera ? { ...camera, type: 'clip', clipId: arg.params[name] } : null;
};

/**
 * A row looked up by id, then its camera.
 * @param {string} name @param {() => ({ [k: string]: Function }|null)} source  @param {string} method
 * @returns {Resolver}
 */
// Read in the request's read scope: this runs before the handler's own scope exists (request-scope.js).
const rowParam = (name, source, method) => async ({ params, context }) => {
  const row = await inReadScope(context, () => source()?.[method]?.(params[name]));
  return row ? cameraRef(context, row.nvrId, row.cameraNo) : null;
};

/** @param {string} name @param {() => ({ status: Function }|null)} packs @returns {Resolver} */
export const evidenceParam = (name, packs) => rowParam(name, packs, 'status');

/** @param {string} name @param {() => ({ get: Function }|null)} bookmarks @returns {Resolver} */
export const bookmarkParam = (name, bookmarks) => rowParam(name, bookmarks, 'get');

/**
 * @param {string} name path parameter of an evidence pack's id @param {() => ({ status: Function }|null)} packs
 * @returns {Resolver} The pack itself: a leaf under the camera it was taken from (policy/tree.js). Rights on
 *   the camera or above reach it; an evidence guest link reaches only its own pack.
 */
export const evidenceItemParam = (name, packs) => async (arg) => {
  const camera = await evidenceParam(name, packs)(arg);
  return camera ? { ...camera, type: 'evidence', evidenceId: arg.params[name] } : null;
};
