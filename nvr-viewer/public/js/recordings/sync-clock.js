// One clock for several cameras played together (sync-view.js). Pure logic, no DOM.
//
// Recordings streamed from the recorder: each camera's player is its own play session, and the
// recorder sends each at the video's own pace, so they stay in step once they start together.
// They do not start together (each session takes its own time to open), so a camera that ends
// up behind the others is restarted further on, by how long its start took. A camera is
// restarted at most a few times per seek, to stay gentle on the recorder's upload.
//
// Saved videos (MP4 on this server): the browser controls them fully, so the first is the clock
// and the others follow it; speed, seek and pause act on all.

/** A camera this far behind the one ahead is restarted. */
export const DRIFT_SECS = 3;
/** Restarts of one camera after one seek, at most. */
export const MAX_RESYNCS = 2;
/** A saved video this far from the clock is moved to it. */
export const CLIP_TOLERANCE_SECS = 0.3;

/**
 * The shared clock: where the camera furthest behind is (nothing is shown ahead of it).
 * @param {(number|null)[]} positions  each playing camera's clock seconds, null while starting
 * @returns {number|null}
 */
export function sharedPosition(positions) {
  const known = positions.filter((p) => Number.isFinite(p));
  return known.length ? Math.min(...known) : null;
}

/**
 * Which cameras to restart, and where, once every camera plays.
 * @param {{ position: number|null, startupSecs: number|null, resyncs: number }[]} cams
 * @param {{ driftSecs?: number, maxResyncs?: number }} [opts]
 * @returns {{ index: number, at: number }[]}
 */
export function resyncPlan(cams, { driftSecs = DRIFT_SECS, maxResyncs = MAX_RESYNCS } = {}) {
  if (cams.length < 2 || cams.some((c) => !Number.isFinite(c.position))) return [];
  const lead = Math.max(...cams.map((c) => c.position));
  return cams
    .map((c, index) => ({ c, index }))
    .filter(({ c }) => lead - c.position > driftSecs && c.resyncs < maxResyncs)
    .map(({ c, index }) => ({ index, at: Math.round(lead + Math.max(0, c.startupSecs ?? 0)) }));
}

/**
 * Where each follower video should be moved to, to match the clock video: null when close enough.
 * @param {number} clock  the first video's time @param {number[]} followers  the others' times
 * @param {number} [tolerance]
 * @returns {(number|null)[]}
 */
export function followerSeeks(clock, followers, tolerance = CLIP_TOLERANCE_SECS) {
  return followers.map((t) => (Math.abs(t - clock) > tolerance ? clock : null));
}
