// Preview pictures for the recordings timeline (server: src/previews, NVR_APP_PREVIEWS=1). The
// bar works in recorder clock seconds; the server keeps pictures by real time. As elsewhere in
// Recordings, the recorder's clock is taken to read like this computer's (see clock.js: today()).
import { timeOfDay } from './clock.js';

/** One request per this many seconds of the bar. */
export const BUCKET_SECS = 60;
/** A picture further than this from the hovered time is labelled with its own time. */
const SAME_TIME_SECS = 60;
const MAX_KEPT = 120;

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
 * Fetches and keeps the nearest picture per camera and minute of the bar.
 * @param {{ fetchFn?: typeof fetch, makeUrl?: (blob: Blob) => string, dropUrl?: (url: string) => void, maxKept?: number }} [deps]
 */
export function createPreviewSource({
  fetchFn = (url) => fetch(url), makeUrl = (blob) => URL.createObjectURL(blob),
  dropUrl = (url) => URL.revokeObjectURL(url), maxKept = MAX_KEPT,
} = {}) {
  /** key -> Promise<{ url: string, at: number }|null>, oldest first */
  const kept = new Map();

  const forget = (key) => {
    const entry = kept.get(key);
    kept.delete(key);
    entry?.then((p) => { if (p) dropUrl(p.url); });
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
      if (!nvrId || !Number.isInteger(cameraNo)) return Promise.resolve(null);
      const bucket = Math.floor(secs / BUCKET_SECS) * BUCKET_SECS;
      const key = `${nvrId}:${cameraNo}:${bucket}`;
      if (!kept.has(key)) {
        kept.set(key, load(nvrId, cameraNo, bucket));
        while (kept.size > maxKept) forget(kept.keys().next().value);
      }
      return kept.get(key);
    },

    /** Gives every picture's memory back (leaving Recordings). */
    clear() { [...kept.keys()].forEach(forget); },
  });
}
