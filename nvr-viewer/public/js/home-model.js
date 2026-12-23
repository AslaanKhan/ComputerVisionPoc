/**
 * What the Home page shows, worked out from the app's state. Pure: no DOM, no requests.
 */
import { recorderStatus } from './health.js';
import { countCameras } from './sidebar.js';
import { mayWatch } from './wall.js';

const DOWN = new Set(['offline', 'auth']);
/** Home lists at most this many cameras with problems; the rest are counted. */
export const MAX_PROBLEMS = 8;
/**
 * How old a recorder's details (disks) may be before Home asks for them again. Long on purpose:
 * every ask is a request to the recorder, and disks change slowly.
 */
export const OVERVIEW_MAX_AGE_MS = 30 * 60_000;

/**
 * A recorder's disks summed up, or why there is nothing to show.
 * @param {{ state: string, data: object|null }|undefined} entry  state.overview[id]
 * @returns {{ kind: 'unknown'|'none'|'hidden'|'disks', failed?: boolean, usedBytes?: number|null, capacityBytes?: number,
 *   healthy?: boolean, disks?: number }}
 */
export function storageOf(entry) {
  const disks = entry?.data?.disks;
  // failed: asked and refused (this person may not see disks) or not answered, so nothing more is coming.
  if (!entry?.data || disks === undefined) return { kind: 'unknown', ...(entry?.state === 'error' ? { failed: true } : {}) };
  if (disks === null) return { kind: 'hidden' };
  if (!disks.length) return { kind: 'none' };
  const capacityBytes = disks.reduce((sum, d) => sum + (d.capacityBytes || 0), 0);
  const known = disks.every((d) => d.capacityBytes && d.freeBytes !== null && d.freeBytes !== undefined);
  const usedBytes = known ? disks.reduce((sum, d) => sum + (d.capacityBytes - d.freeBytes), 0) : null;
  return { kind: 'disks', usedBytes, capacityBytes, healthy: disks.every((d) => d.healthy), disks: disks.length };
}

/**
 * One line per recorder: its state, its cameras and its storage.
 * @param {{ nvrs: object[], cameras: Record<string, object[]>, health: Record<string, object>,
 *   overview: Record<string, object> }} s
 */
export function recorderRows(s) {
  return s.nvrs.map((nvr) => {
    const list = s.cameras[nvr.id];
    const counts = list ? countCameras(list) : null;
    const status = recorderStatus(s.health[nvr.id], counts);
    const total = counts?.total ?? null;
    return {
      id: nvr.id,
      name: nvr.name,
      tone: status.tone,
      label: status.label,
      title: status.title,
      isCamera: nvr.deviceKind === 'camera',
      total,
      working: counts ? counts.total - counts.offline : null,
      storage: storageOf(s.overview[nvr.id]),
    };
  });
}

/**
 * Recorders that do not answer, then cameras that send no video, worst first.
 * @param {{ nvrs: object[], cameras: Record<string, object[]>, health: Record<string, object> }} s
 * @returns {{ items: object[], more: number }}
 */
export function problemList(s) {
  const recorders = s.nvrs
    .filter((n) => DOWN.has(s.health[n.id]?.status) || s.health[n.id]?.status === 'error')
    .map((n) => ({
      kind: 'recorder', nvrId: n.id, name: n.name, tone: DOWN.has(s.health[n.id].status) ? 'offline' : 'warn',
      text: recorderStatus(s.health[n.id], null).label,
    }));
  const down = new Set(recorders.map((r) => r.nvrId));
  const cameras = s.nvrs
    .filter((n) => !down.has(n.id))
    .flatMap((n) => (s.cameras[n.id] ?? [])
      .filter((c) => c.online === false)
      .map((c) => ({ kind: 'camera', nvrId: n.id, cameraNo: c.cameraNo, name: c.name, recorder: n.name, tone: 'warn', text: 'No video' })));
  const all = [...recorders, ...cameras];
  return { items: all.slice(0, MAX_PROBLEMS), more: Math.max(0, all.length - MAX_PROBLEMS) };
}

/** A camera's dot: sending video, not sending, or not known (its recorder is silent, or not asked yet). */
const cameraTone = (camera, recorderDown) => {
  if (recorderDown || typeof camera.online !== 'boolean') return 'checking';
  return camera.online ? 'online' : 'warn';
};

/**
 * Every camera at a glance, by recorder: names and states only, from what the app already knows.
 * Asks the recorders nothing. Single cameras are left out (the recorder table shows them), and so
 * are recorders whose cameras have not been read yet.
 * @param {{ nvrs: object[], cameras: Record<string, object[]>, health: Record<string, object> }} s
 * @returns {{ id: string, name: string, down: boolean, cameras: { cameraNo: number, name: string, tone: string }[] }[]}
 */
export function cameraBoard(s) {
  return s.nvrs
    .filter((n) => n.deviceKind !== 'camera' && s.cameras[n.id]?.some(mayWatch))
    .map((n) => {
      const down = DOWN.has(s.health[n.id]?.status);
      return {
        id: n.id,
        name: n.name,
        down,
        cameras: s.cameras[n.id].filter(mayWatch).map((c) => ({ cameraNo: c.cameraNo, name: c.name, tone: cameraTone(c, down) })),
      };
    });
}

/**
 * The one sentence at the top of Home.
 * @param {{ nvrs: object[], nvrsLoaded: boolean, cameras: Record<string, object[]>, health: Record<string, object> }} s
 * @returns {{ tone: 'online'|'warn'|'offline'|'checking', text: string }}
 */
export function siteSummary(s) {
  if (!s.nvrsLoaded) return { tone: 'checking', text: 'Checking your recorders…' };
  if (!s.nvrs.length) return { tone: 'checking', text: 'No recorders yet' };
  const down = s.nvrs.filter((n) => DOWN.has(s.health[n.id]?.status)).length;
  const counts = countCameras(Object.values(s.cameras).flat());
  const noun = s.nvrs.some((n) => n.deviceKind === 'camera') ? 'device' : 'recorder';
  if (down) {
    const nouns = s.nvrs.length === 1 ? noun : `${noun}s`;
    return { tone: 'offline', text: `${down} of ${s.nvrs.length} ${nouns} ${down === 1 ? 'is' : 'are'} not responding` };
  }
  if (!counts.total) return { tone: 'checking', text: `${s.nvrs.length} ${noun}${s.nvrs.length === 1 ? '' : 's'} · loading cameras…` };
  const working = counts.total - counts.offline;
  if (counts.offline) return { tone: 'warn', text: `${working} of ${counts.total} cameras are sending video` };
  return { tone: 'online', text: `All ${counts.total} cameras are sending video` };
}

/**
 * Recorders whose disks Home should ask about now: answering, and not asked recently. Details
 * already read elsewhere (the recorder's details panel) count as recent.
 * @param {{ nvrs: object[], health: Record<string, object>, overview: Record<string, object> }} s
 * @param {Record<string, number>} askedAt  when Home last asked each recorder
 * @param {number} now
 * @returns {string[]}
 */
export function overviewsToLoad(s, askedAt, now) {
  return s.nvrs
    .filter((n) => s.health[n.id]?.status === 'online' && n.deviceKind !== 'camera')
    .filter((n) => s.overview[n.id]?.state !== 'loading')
    .filter((n) => now - (askedAt[n.id] ?? (s.overview[n.id] ? now : 0)) > OVERVIEW_MAX_AGE_MS)
    .map((n) => n.id);
}
