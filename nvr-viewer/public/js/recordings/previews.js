// Preview pictures for the recordings timeline (server: src/previews, NVR_APP_PREVIEWS=1). The
// bar works in recorder clock seconds; the server keeps pictures by real time. As elsewhere in
// Recordings, the recorder's clock is taken to read like this computer's (see clock.js: today()).
import { timeOfDay } from './clock.js';
import { authFetch } from '../auth/auth-fetch.js';

/** One request per this many seconds of the bar. */
export const BUCKET_SECS = 60;
/** A picture further than this from the hovered time is labelled with its own time. */
const SAME_TIME_SECS = 60;
const MAX_KEPT = 120;
/** Pictures for times this close to now may still be beaten by a newer one... */
const RECENT_MS = 10 * 60_000;
/** ...so they are asked again after this long. */
const FRESH_MS = 60_000;

/** Clock seconds (fields read as UTC) to the instant those fields mean on this computer. @param {number} secs */
export function clockToEpochMs(secs) {
  const d = new Date(secs * 1000);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()).getTime();
}

/** An instant to clock seconds on this computer's clock. @param {number} ms */
export function epochToClock(ms) {
  const d = new Date(ms);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()) / 1000;
}

/** "10:15:30", plus the picture's own time when it is from further away. */
export function hoverCaption(secs, picture) {
  const at = timeOfDay(secs);
  if (!picture || Math.abs(picture.at - secs) < SAME_TIME_SECS) return at;
  return `${at} · picture from ${timeOfDay(picture.at)}`;
}

/**
 * Fetches and keeps the nearest picture per camera and minute of the bar. A missing picture is
 * not remembered, and a picture for a time near now is asked again after a minute.
 * @param {{ fetchFn?: typeof fetch, makeUrl?: (blob: Blob) => string, dropUrl?: (url: string) => void,
 *   maxKept?: number, now?: () => number, recentMs?: number, freshMs?: number }} [deps]
 *   recentMs: how close to now a picture may still change (the server's maxGapMs)
 */
export function createPreviewSource({
  fetchFn = (url) => authFetch(url), makeUrl = (blob) => URL.createObjectURL(blob),
  dropUrl = (url) => URL.revokeObjectURL(url), maxKept = MAX_KEPT,
  now = Date.now, recentMs = RECENT_MS, freshMs = FRESH_MS,
} = {}) {
  /** key -> { picture: Promise<{ url: string, at: number }|null>, until: number }, oldest first */
  const kept = new Map();
  let cleared = false;

  const forget = (key) => {
    const entry = kept.get(key);
    kept.delete(key);
    entry?.picture.then((p) => { if (p) dropUrl(p.url); });
  };

  /** Keeps a fetch; a missing picture is dropped once known, so it is asked again next time. */
  const keep = (key, picture, until) => {
    const entry = { picture, until };
    kept.set(key, entry);
    picture.then((p) => { if (!p && kept.get(key) === entry) kept.delete(key); });
    while (kept.size > maxKept) forget(kept.keys().next().value);
  };

  async function load(nvrId, cameraNo, bucket) {
    try {
      const at = clockToEpochMs(bucket + BUCKET_SECS / 2);
      const res = await fetchFn(`api/nvrs/${encodeURIComponent(nvrId)}/previews/${cameraNo}?at=${at}`);
      const taken = Number(res.headers.get('x-preview-at'));
      if (!res.ok || !Number.isFinite(taken)) return null;
      return Object.freeze({ url: makeUrl(await res.blob()), at: epochToClock(taken) });
    } catch {
      return null;
    }
  }

  return Object.freeze({
    /**
     * @param {() => string} nvrIdOf @param {() => number|string|null} cameraNoOf
     * @returns {(secs: number) => Promise<{ url: string, at: number }|null>}
     */
    forCamera: (nvrIdOf, cameraNoOf) => (secs) => {
      const nvrId = nvrIdOf();
      const cameraNo = cameraNoOf();
      if (cleared || !nvrId || !Number.isInteger(cameraNo)) return Promise.resolve(null);
      const bucket = Math.floor(secs / BUCKET_SECS) * BUCKET_SECS;
      const key = `${nvrId}:${cameraNo}:${bucket}`;
      const existing = kept.get(key);
      if (existing && existing.until > now()) return existing.picture;
      if (existing) forget(key);
      const recent = clockToEpochMs(bucket + BUCKET_SECS) + recentMs > now();
      keep(key, load(nvrId, cameraNo, bucket), recent ? now() + freshMs : Infinity);
      return kept.get(key).picture;
    },

    /** Gives every picture's memory back and fetches no more (leaving Recordings). */
    clear() {
      cleared = true;
      [...kept.keys()].forEach(forget);
    },
  });
}
