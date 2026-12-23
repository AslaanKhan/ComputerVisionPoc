// What the person may do with recorders kept on this PC. They typed the recorder's own login, so the
// recorder itself decides; the page only needs to know which controls make sense. Our server's document
// (what they may do there) is kept as it is and the local recorders are added to it.
import { createHash } from 'node:crypto';

/** Everything the page offers for a recorder that is reached directly. */
export const LOCAL_RECORDER_PERMS = Object.freeze([
  'recorders.read', 'recorders.manage', 'recorders.reconnect', 'health.view', 'events.view',
  'settings.read', 'settings.write', 'settings.backup', 'settings.restore',
  'live.view', 'live.hd', 'live.audio', 'ptz.control', 'clips.record', 'playback.view', 'previews.view',
  'exports.create', 'exports.read', 'exports.download', 'evidence.create', 'evidence.read', 'evidence.download',
  'bookmarks.read', 'bookmarks.write',
]);
/** The features someone in no organisation needs to use this PC's own recorders. */
const LOCAL_FEATURES = Object.freeze(['live.view', 'live.hd', 'live.audio', 'live.ptz', 'live.views', 'live.customLayouts', 'live.wall',
  'live.popout', 'live.replay', 'live.clips', 'recordings.playback', 'recordings.sync', 'recordings.events', 'recordings.export',
  'recordings.evidence', 'recordings.bookmarks', 'recorders.direct', 'health.recorder', 'tools.reconnect', 'settings.read', 'settings.write',
  'settings.backup']);
/** Not a recorder: it makes "Add recorder" show for everyone, since anyone may add one to their own PC. */
const THIS_PC = 'this-pc';

/** A short word that changes when the set of local recorders does; it joins the server's policy version. */
export const localRevision = (ids) => createHash('sha256').update([...ids].sort().join(',')).digest('hex').slice(0, 8);

/** @param {string|undefined} serverVersion @param {readonly string[]} ids */
export const policyVersion = (serverVersion, ids) => `${serverVersion || 'none'}.${localRevision(ids)}`;

/**
 * @param {object|null} doc  the server's capability document; null for someone in no organisation
 * @param {readonly string[]} ids  the local recorders shown on their own
 * @returns {object|null}
 */
export function withLocalRecorders(doc, ids) {
  if (!doc && ids.length === 0) return null;
  const base = doc ?? {
    mode: 'member', org: null, orgPerms: ['views.read', 'views.manage'], platformPerms: [], recorderPerms: {}, cameraPerms: {},
    features: Object.fromEntries(LOCAL_FEATURES.map((f) => [f, true])), featureWhyOff: {},
  };
  return {
    ...base,
    version: policyVersion(base.version, ids),
    recorderPerms: {
      ...base.recorderPerms, [THIS_PC]: ['recorders.manage'],
      ...Object.fromEntries(ids.map((id) => [id, [...LOCAL_RECORDER_PERMS]])),
    },
  };
}

/**
 * Whether this person may use `perm` on every camera of a server recorder, with no time limits. Only then
 * may its video come straight from the recorder: anything narrower is for our server to enforce.
 * `playbackMaxDays` is the most generous limit anywhere, so it says nothing about one recorder unless the
 * right is held on the whole organisation; `playbackOpen` names the recorders without a limit (a server
 * that does not send it: those recordings come through the server).
 * @param {object|null} doc @param {string} recorderId @param {string} perm
 */
export function mayGoDirect(doc, recorderId, perm) {
  if (!doc || doc.support || doc.blocked) return false;
  const isOrgWide = Boolean(doc.orgPerms?.includes(perm));
  if (!isOrgWide && !doc.recorderPerms?.[recorderId]?.includes(perm)) return false;
  const { until = null, playbackMaxDays = null, playbackOpen = [] } = doc.constraints ?? {};
  if (until !== null) return false;
  if (perm !== 'playback.view') return true;
  return isOrgWide ? playbackMaxDays === null : playbackOpen.includes(recorderId);
}
