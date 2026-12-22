// Resource resolvers for route access declarations (user-management spec §9.1): each turns a request
// into the ResourceRef that can() judges (src/policy/tree.js), or null when there is none (can() then
// answers NOT_FOUND, so a bad id never reveals anything). A resolver gets { params, url, req, context }.
// The legacy principal is judged without one, so access.js resolves only for real principals.
import { readJson } from './http-utils.js';
import { parseClipId } from '../clips/mp4-jobs.js';

/** @typedef {import('../policy/tree.js').ResourceRef} ResourceRef */
/**
 * @typedef {{ params: Record<string, string>, url: URL, req: import('node:http').IncomingMessage|null,
 *   context: { snap: { org: { id: string } } } }} ResolverArg
 * @typedef {(arg: ResolverArg) => ResourceRef|null|Promise<ResourceRef|null>} Resolver
 */

const RECORDER_RE = /^[a-f0-9]{8}$/;
const STREAM_ID_RE = /^\d{3,5}$/;
const STREAM_NAME_RE = /^nvr_(?<id>[a-f0-9]{8})_(?<streamId>\d{3,5})$/;
const MAX_CAMERA_NO = 256;

const orgOf = (context) => context.snap.org.id;
const validCamera = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_CAMERA_NO;
/** The camera of a stream id: camera * 100 + stream type (101 = camera 1, main). */
const cameraOfStream = (streamId) => (STREAM_ID_RE.test(String(streamId ?? '')) ? Math.floor(Number(streamId) / 100) : NaN);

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

/** @param {string} rec @param {string} key  path parameter, query parameter @returns {Resolver} */
export const cameraFromQuery = (rec, key) => ({ params, url, context }) => {
  const raw = url.searchParams.get(key);
  return raw === null ? null : cameraRef(context, params[rec], Number(raw));
};

/** Recorder and camera from a JSON body: nvrId + cameraNo, a stream name, or a streamId under the path's recorder. */
function cameraOfBody(body, pathRecorder) {
  const named = STREAM_NAME_RE.exec(String(body?.stream ?? ''))?.groups;
  if (named) return { recorderId: named.id, cameraNo: cameraOfStream(named.streamId) };
  const recorderId = pathRecorder ?? body?.nvrId;
  if (body?.cameraNo !== undefined) return { recorderId, cameraNo: Number(body.cameraNo) };
  return { recorderId, cameraNo: cameraOfStream(body?.streamId) };
}

/**
 * The camera a JSON body names. The body is read once and kept for the handler (http-utils readJson).
 * @param {{ recorder?: string }} [opts]  recorder: the path parameter of the recorder, when it is in the path
 * @returns {Resolver}
 */
export const cameraFromBody = ({ recorder } = {}) => async ({ params, req, context }) => {
  const found = cameraOfBody(await readJson(req), recorder ? params[recorder] : undefined);
  return cameraRef(context, found.recorderId, found.cameraNo);
};

/** @returns {Resolver} The site a body names (`siteId`), or the org when it names none (its first site). */
export const siteFromBody = () => async ({ req, context }) => {
  const siteId = (await readJson(req))?.siteId;
  return typeof siteId === 'string' && siteId ? { type: 'site', orgId: orgOf(context), siteId } : { type: 'org', orgId: orgOf(context) };
};

/** @param {string} name path parameter of a saved video's id @returns {Resolver} Its recorder's camera. */
export const clipParam = (name) => ({ params, context }) => {
  const clip = parseClipId(params[name]);
  if (!clip) return null;
  return cameraRef(context, clip.nvrId, clip.kind === 'live' ? cameraOfStream(clip.source) : clip.source);
};

/**
 * A row looked up by id, then its camera.
 * @param {string} name @param {() => ({ [k: string]: Function }|null)} source  @param {string} method
 * @returns {Resolver}
 */
const rowParam = (name, source, method) => async ({ params, context }) => {
  const row = await source()?.[method]?.(params[name]);
  return row ? cameraRef(context, row.nvrId, row.cameraNo) : null;
};

/** @param {string} name @param {() => ({ status: Function }|null)} packs @returns {Resolver} */
export const evidenceParam = (name, packs) => rowParam(name, packs, 'status');

/** @param {string} name @param {() => ({ get: Function }|null)} bookmarks @returns {Resolver} */
export const bookmarkParam = (name, bookmarks) => rowParam(name, bookmarks, 'get');
