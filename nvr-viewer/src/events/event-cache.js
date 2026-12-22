// Recent answers of the events route, kept a little while per recorder, day, kind and camera, so
// the events list and the event marks on the timeline do not ask the recorder twice for the same
// thing. A day that is over is kept for minutes; today (it still grows) for a minute.
export const PAST_KEEP_MS = 10 * 60_000;
export const RECENT_KEEP_MS = 60_000;
const MAX_ENTRIES = 300;
/** A day counts as over this long after its end on this server's clock (recorders drift a little). */
const OVER_AFTER_SECS = 3600;

/** This server's clock time as clock seconds (local fields read as UTC, as recordings/clock.js). */
const localClockSecs = (ms) => {
  const d = new Date(ms);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()) / 1000;
};

/**
 * @param {{ now?: () => number, pastKeepMs?: number, recentKeepMs?: number, maxEntries?: number }} [opts]
 */
export function createEventCache({ now = Date.now, pastKeepMs = PAST_KEEP_MS, recentKeepMs = RECENT_KEEP_MS, maxEntries = MAX_ENTRIES } = {}) {
  const entries = new Map();

  /**
   * @param {{ id: string, updatedAt?: string }} nvr
   * @param {{ from: number, to: number, filter: string, cameraNos: number[]|null }} q
   */
  const keyOf = (nvr, q) => [nvr.id, nvr.updatedAt ?? '', q.from, q.to, q.filter, q.cameraNos?.join(',') ?? '*'].join('|');

  /**
   * The cached answer, or `run()`'s, which is then kept. Failures are not kept.
   * @template T @param {object} nvr @param {object} query @param {() => Promise<T>} run @returns {Promise<{ value: T, cached: boolean }>}
   */
  async function get(nvr, query, run) {
    const key = keyOf(nvr, query);
    const hit = entries.get(key);
    if (hit && hit.until > now()) return { value: hit.value, cached: true };
    entries.delete(key);
    const value = await run();
    const over = query.to + OVER_AFTER_SECS < localClockSecs(now());
    entries.set(key, { value, until: now() + (over ? pastKeepMs : recentKeepMs) });
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    return { value, cached: false };
  }

  return Object.freeze({ get, size: () => entries.size, clear: () => entries.clear() });
}
