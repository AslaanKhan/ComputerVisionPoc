// Item-by-item filtering for `filter: true` routes and the camera checks inside handlers (user-management
// spec §9.1, §9.3): every item of a list is passed through ctx.can on its own recorder or camera, so a
// list never shows what the principal holds no right to. The legacy principal (JSON mode, sign-in off)
// holds everything, so for it nothing is filtered and the answers are exactly today's.
import { PERMISSIONS } from '../policy/permissions.js';
import { parseClipId } from '../clips/mp4-jobs.js';
import { cameraOfStream } from './body-camera.js';
import { clockSecondsAt } from '../recordings/clock.js';
import { connectionOf, toPublic } from '../repos/recorder-rules.js';

const RECORDER_RE = /^[a-f0-9]{8}$/;
const MAX_CAMERA_NO = 256;

/** The permissions that make a camera visible in a recorder's camera list ("any camera right"). */
export const CAMERA_PERMS = Object.freeze(Object.values(PERMISSIONS)
  .filter((p) => p.scope === 'org' && p.level === 'camera').map((p) => p.key));

/** Everything is visible to the legacy principal: skip the per-item work. */
export const seesEverything = (context) => context.principal?.kind === 'legacy';

const orgOf = (context) => context.snap?.org.id ?? null;

/**
 * The ref of a recorder or (with a camera number) one of its cameras, or null for a bad id.
 * @returns {import('../policy/tree.js').ResourceRef|null}
 */
export function refOf(context, recorderId, cameraNo = null) {
  if (!RECORDER_RE.test(String(recorderId ?? ''))) return null;
  if (cameraNo === null || cameraNo === undefined) return { type: 'recorder', orgId: orgOf(context), recorderId };
  const n = Number(cameraNo);
  if (!Number.isInteger(n) || n < 1 || n > MAX_CAMERA_NO) return null;
  return { type: 'camera', orgId: orgOf(context), recorderId, cameraNo: n };
}

/**
 * May the request's principal use `perm` on this recorder or camera?
 * @param {import('./context.js').RequestContext} context @param {string} perm
 * @param {string} recorderId @param {number|null} [cameraNo]
 */
export function allows(context, perm, recorderId, cameraNo = null) {
  if (seesEverything(context)) return true;
  const ref = refOf(context, recorderId, cameraNo);
  return Boolean(ref) && context.can(perm, ref).allow;
}

/**
 * The obligations of `perm` on one camera (its own playback window, until, …), or null when it is not
 * allowed there. An item of a filtered list carries its own camera's, never the first allowing camera's.
 * @returns {{ playbackFrom?: number|null, playbackTo?: number|null, until?: number|null }|null}
 */
export function cameraObligations(context, perm, recorderId, cameraNo) {
  if (seesEverything(context)) return {};
  const ref = refOf(context, recorderId, cameraNo);
  const decision = ref ? context.can(perm, ref) : null;
  return decision?.allow ? decision.obligations ?? {} : null;
}

/** Does any camera permission hold on this camera (the camera list)? */
export const seesCamera = (context, recorderId, cameraNo) => seesEverything(context)
  || CAMERA_PERMS.some((perm) => allows(context, perm, recorderId, cameraNo));

/**
 * Is the recorder in the principal's list: recorders.read on it, or any camera right on one of its cameras
 * (a camera shared on its own shows its recorder, spec §9.3)?
 */
export function seesRecorder(context, recorderId) {
  if (allows(context, 'recorders.read', recorderId)) return true;
  const tree = context.snap?.tree;
  const row = tree?.recorders.find((r) => r.publicId === recorderId);
  if (!row) return false;
  return tree.cameras.filter((c) => c.recorderId === row.id).some((c) => seesCamera(context, recorderId, c.cameraNo));
}

/**
 * The items the principal may see with `perm`, each located by `where(item)` -> { recorderId, cameraNo? }.
 * @template T
 * @param {import('./context.js').RequestContext} context @param {string} perm @param {readonly T[]} items
 * @param {(item: T) => { recorderId: string, cameraNo?: number|null }} where
 * @returns {T[]}
 */
export function filterItems(context, perm, items, where) {
  if (seesEverything(context)) return [...items];
  return items.filter((item) => {
    const { recorderId, cameraNo = null } = where(item);
    return allows(context, perm, recorderId, cameraNo);
  });
}

/**
 * The recorder and camera a saved clip is of ({ recorderId: '' } for an id that is not a clip's: never allowed).
 * @param {string} clipId
 */
export function clipCamera(clipId) {
  const clip = parseClipId(clipId);
  if (!clip) return { recorderId: '' };
  return { recorderId: clip.nvrId, cameraNo: clip.kind === 'live' ? cameraOfStream(clip.source) : clip.source };
}

/**
 * Is an item of one recorder visible: on its camera when it names one, else on the recorder (events and
 * alerts without a camera: disk, login, the recorder itself)?
 */
export const allowsItem = (context, perm, recorderId, cameraNo) => (Number.isInteger(cameraNo) && cameraNo > 0
  ? allows(context, perm, recorderId, cameraNo) : allows(context, perm, recorderId));

/** A recorder's row in the policy tree, by its public id or uuid; null when the tree has none (JSON mode). */
const treeRecorder = (context, recorderId) => context.snap?.tree?.recorders.find((r) => r.publicId === recorderId || r.id === recorderId) ?? null;

/**
 * The database ids of a recorder for the org pages (sharing, sites): { uuid, siteId }. Without a policy
 * tree (JSON mode) the uuid is the public id and there is no site.
 * @param {import('./context.js').RequestContext} context @param {string} publicId
 * @returns {{ uuid: string, siteId: string|null }}
 */
export function recorderIds(context, publicId) {
  const row = treeRecorder(context, publicId);
  return { uuid: row?.id ?? publicId, siteId: row?.siteId ?? null };
}

/** How a recorder is reached: told only to recorders.manage (security review finding 5). */
const CONNECTION_FIELDS = Object.freeze(['host', 'httpPort', 'rtspPort', 'sdkPort', 'useHttps', 'username', 'registrationId',
  'deviceId', 'tlsPin', 'tlsWaiting', 'hasIsupKey']);

/**
 * A recorder as GET /api/nvrs shows it to this principal (spec §9.3): everything but its secrets with
 * recorders.manage; without it, nothing of how it is reached; with no recorders.read on the recorder itself (a
 * camera shared on its own), only what the live and recordings pages need to name and draw it.
 * @param {import('./context.js').RequestContext} context @param {Record<string, any>} record  the stored recorder
 * @returns {Record<string, unknown>}
 */
export function recorderView(context, record) {
  const ids = recorderIds(context, record.id);
  const shown = { ...toPublic(record), connection: connectionOf(record), ...ids };
  if (allows(context, 'recorders.manage', record.id)) return shown;
  if (allows(context, 'recorders.read', record.id)) {
    return Object.fromEntries(Object.entries(shown).filter(([key]) => !CONNECTION_FIELDS.includes(key)));
  }
  const { id, name, vendor, deviceKind, connection, updatedAt } = shown;
  return { id, name, vendor, deviceKind: deviceKind ?? 'recorder', connection, updatedAt, ...ids };
}

/** A camera's uuid from the policy tree, or null (JSON mode, or a camera not saved yet). */
export function cameraUuid(context, publicId, cameraNo) {
  const row = treeRecorder(context, publicId);
  return (row && context.snap.tree.cameras.find((c) => c.recorderId === row.id && c.cameraNo === cameraNo)?.id) ?? null;
}

/**
 * The IANA time zone of a recorder's site, the clock the recorder keeps; null when it is not known (JSON
 * mode), and then this server's own clock stands in for it (recordings/clock.js).
 * @param {import('./context.js').RequestContext} context @param {string} recorderId  its public id
 * @returns {string|null}
 */
export function recorderTimeZone(context, recorderId) {
  const row = treeRecorder(context, recorderId);
  return (row && context.snap.tree.sites?.find((s) => s.id === row.siteId)?.timeZone) || null;
}

/**
 * The window of recordings the principal may see on one recorder, on the recorder's own clock in seconds
 * (the recordings code's unit): { from, to }, each null when open. The decision's moments are turned into
 * the recorder's wall time with its site's time zone.
 * @param {import('./context.js').RequestContext & { decision?: { obligations?: object } }} context
 * @param {string} recorderId
 * @param {{ playbackFrom?: number|null, playbackTo?: number|null }} [obligations]  the route's decision's by default
 * @returns {{ from: number|null, to: number|null }}
 */
export function playbackWindowOf(context, recorderId, obligations = context.decision?.obligations ?? {}) {
  const zone = recorderTimeZone(context, recorderId);
  const secs = (ms, round) => (Number.isFinite(ms) ? round(clockSecondsAt(ms, zone)) : null);
  return Object.freeze({ from: secs(obligations.playbackFrom, Math.ceil), to: secs(obligations.playbackTo, Math.floor) });
}

/**
 * Who opened a play session, so only they (or exports.manage) may steer and stop it (spec §9.3): the sign-in
 * session for a user, else the API key or the guest link; the legacy principal is one owner.
 * @param {import('./context.js').RequestContext} context
 * @returns {string}
 */
export function ownerKeyOf(context) {
  const p = context.principal ?? {};
  if (p.kind === 'legacy') return 'legacy';
  const id = p.sessionId ?? p.apiKey?.id ?? p.shareLink?.id ?? p.userId ?? '';
  return `${p.kind}:${id}`;
}

/** At most this many play sessions are remembered with their owners; the oldest is forgotten first. */
const MAX_OWNED_SESSIONS = 2000;

/**
 * The owners of open play sessions: several people asking for the same moment share one stream name.
 * @returns {{ add: (name: string, owner: string) => void, has: (name: string, owner: string) => boolean,
 *   drop: (name: string, owner: string) => number }}  drop answers how many owners are left
 */
export function createSessionOwners() {
  const owners = new Map();
  return Object.freeze({
    add(name, owner) {
      const set = owners.get(name) ?? new Set();
      owners.delete(name);
      owners.set(name, new Set([...set, owner]));
      if (owners.size > MAX_OWNED_SESSIONS) owners.delete(owners.keys().next().value);
    },
    has: (name, owner) => Boolean(owners.get(name)?.has(owner)),
    drop(name, owner) {
      const left = new Set([...(owners.get(name) ?? [])].filter((o) => o !== owner));
      if (left.size) owners.set(name, left); else owners.delete(name);
      return left.size;
    },
  });
}
