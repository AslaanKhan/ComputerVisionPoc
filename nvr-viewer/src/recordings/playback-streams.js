// Playback streams registered with go2rtc. Each viewer's play session gets its own stream
// (a seek is a new one), which the page closes when it is done. Streams the page forgot to
// close (tab closed, network gone) are removed once nobody has watched them for a while, so
// they never pile up.
import { randomBytes } from 'node:crypto';

/** nvr_<recorder id>_pb_<camera>_<start, clock seconds>_<random>: unique per play session. */
export const PLAYBACK_NAME_RE = /^nvr_(?<nvrId>[a-f0-9]{8})_pb_(?<cameraNo>\d{1,3})_(?<start>\d{9,11})_(?<tag>[a-f0-9]{6})$/;
export const MAX_STREAMS = 16;
const SWEEP_EVERY_MS = 30_000;
/** A new stream is left alone this long: the page may not have connected its player yet. */
const GRACE_MS = 45_000;
/** Seen unwatched this many sweeps in a row: removed. */
const IDLE_SWEEPS = 2;
const MAX_AGE_MS = 8 * 3600_000;

/**
 * @param {string} nvrId @param {number} cameraNo @param {number} start  clock seconds
 * @param {string} [tag]  6 hex characters; random by default
 */
export function playbackStreamName(nvrId, cameraNo, start, tag = randomBytes(3).toString('hex')) {
  return `nvr_${nvrId}_pb_${cameraNo}_${start}_${tag}`;
}

/** @param {unknown} name @returns {{ nvrId: string, cameraNo: number, start: number }|null} */
export function parsePlaybackName(name) {
  const g = PLAYBACK_NAME_RE.exec(String(name ?? ''))?.groups;
  return g ? { nvrId: g.nvrId, cameraNo: Number(g.cameraNo), start: Number(g.start) } : null;
}

/**
 * @param {{ media: { registerStream: Function, removeStream?: Function, streamConsumers?: Function, hasStream?: Function },
 *   now?: () => number, timers?: { setInterval: Function, clearInterval: Function }, maxStreams?: number }} deps
 */
export function createPlaybackStreams({ media, now = Date.now, timers = globalThis, maxStreams = MAX_STREAMS }) {
  /** name -> { nvrId, sources, openedAt, idleSweeps } */
  const streams = new Map();
  let timer = null;

  async function close(name) {
    if (!streams.has(name)) return false;
    streams.delete(name);
    await media.removeStream?.(name);
    return true;
  }

  /** Removes streams nobody watches any more, and any older than MAX_AGE_MS. */
  async function sweep() {
    for (const [name, entry] of [...streams.entries()]) {
      const age = now() - entry.openedAt;
      if (age > MAX_AGE_MS) { await close(name); continue; }
      if (age < GRACE_MS) continue;
      const watching = await media.streamConsumers?.(name);
      if (watching === null || watching === undefined) continue; // go2rtc did not answer: ask next time
      const idleSweeps = watching > 0 ? 0 : entry.idleSweeps + 1;
      if (idleSweeps >= IDLE_SWEEPS) await close(name);
      else if (streams.has(name)) streams.set(name, { ...entry, idleSweeps });
    }
  }

  const oldestFirst = () => [...streams.entries()].sort((a, b) => a[1].openedAt - b[1].openedAt).map(([n]) => n);

  return Object.freeze({
    /**
     * Registers a play session's stream; the oldest are closed past the limit.
     * @param {string} name @param {string[]} sources @returns {Promise<boolean>} whether go2rtc took it
     */
    async open(name, sources) {
      const parts = parsePlaybackName(name);
      if (!parts) return false;
      const excess = oldestFirst().slice(0, Math.max(0, streams.size + 1 - maxStreams));
      await Promise.all(excess.map(close));
      if (!(await media.registerStream(name, sources))) return false;
      streams.set(name, { nvrId: parts.nvrId, sources: [...sources], openedAt: now(), idleSweeps: 0 });
      return true;
    },

    has: (name) => streams.has(name),

    /** For the media proxy: registers an open session's stream again after go2rtc restarted. */
    async ensure(name) {
      const entry = streams.get(name);
      if (!entry) return false;
      if (await media.hasStream?.(name)) return true;
      return media.registerStream(name, entry.sources);
    },

    close,

    /** Closes every play session of a recorder (it was removed or changed). */
    async closeRecorder(nvrId) {
      const mine = [...streams.entries()].filter(([, e]) => e.nvrId === nvrId).map(([n]) => n);
      await Promise.all(mine.map(close));
    },

    sweep,

    size: () => streams.size,

    start() {
      if (timer) return;
      timer = timers.setInterval(() => { sweep().catch(() => undefined); }, SWEEP_EVERY_MS);
      timer?.unref?.();
    },

    stop() {
      if (timer) timers.clearInterval(timer);
      timer = null;
    },
  });
}
