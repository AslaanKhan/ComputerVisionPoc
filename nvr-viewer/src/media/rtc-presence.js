// Low-delay (WebRTC) viewers, for the warm keeper. A WebRTC tile closes its /media WebSocket once
// WebRTC has taken over, so the media proxy counts it as gone although it still watches. The
// low-delay page therefore says "still watching" every few seconds (POST /api/live-presence);
// each page counts as one viewer until it says it left or stops saying anything.

import { LIVE_STREAM_RE } from './live-stats.js';

const VIEWER_RE = /^[a-f0-9]{16}$/;

/** A page that has not been heard from for this long has left. */
export const PRESENCE_TTL_MS = 25_000;
/** Most low-delay viewers tracked at once (far above any real wall). */
export const MAX_PRESENT = 512;

/**
 * @param {{ keeper: { viewerJoined: (n: string) => void, viewerPlaying: (n: string) => void, viewerLeft: (n: string) => void }|null,
 *   ttlMs?: number }} opts
 */
export function createRtcPresence({ keeper, ttlMs = PRESENCE_TTL_MS }) {
  const present = new Map(); // `${stream} ${viewer}` -> { stream, timer }

  const leave = (key) => {
    const entry = present.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    present.delete(key);
    keeper?.viewerLeft(entry.stream);
  };

  return Object.freeze({
    /**
     * A page still watches (`watching`) or has left. @param {string} stream @param {string} viewer
     * @param {boolean} watching @returns {boolean} false when the page could not be counted (too many)
     */
    beat(stream, viewer, watching) {
      const key = `${stream} ${viewer}`;
      if (!watching) { leave(key); return true; }
      const entry = present.get(key);
      if (entry) {
        entry.timer.refresh();
        return true;
      }
      if (present.size >= MAX_PRESENT) return false;
      const timer = setTimeout(() => leave(key), ttlMs);
      timer.unref?.();
      present.set(key, { stream, timer });
      keeper?.viewerJoined(stream);
      keeper?.viewerPlaying(stream);
      return true;
    },

    /** How many low-delay pages are counted now. */
    size: () => present.size,

    stop() { [...present.keys()].forEach(leave); },
  });
}

/**
 * Checks a page's heartbeat: { stream, viewer, watching }.
 * @param {unknown} body @returns {{ value?: { stream: string, viewer: string, watching: boolean }, error?: string }}
 */
export function validatePresence(body) {
  if (!body || typeof body !== 'object') return { error: 'Send a stream, a viewer and whether it is watching.' };
  const { stream, viewer, watching } = /** @type {Record<string, unknown>} */ (body);
  if (typeof stream !== 'string' || !LIVE_STREAM_RE.test(stream)) return { error: 'Unknown stream.' };
  if (typeof viewer !== 'string' || !VIEWER_RE.test(viewer)) return { error: 'viewer must be 16 hex characters.' };
  if (typeof watching !== 'boolean') return { error: 'watching must be true or false.' };
  return { value: Object.freeze({ stream, viewer, watching }) };
}
