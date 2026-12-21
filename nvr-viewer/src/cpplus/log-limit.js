// Keeps the Auto Connect listener's log readable when something on the internet keeps dialling
// it: a warning is written at most once a minute per key (the dialler's address and the kind
// of warning), and ids the dialler chose are shortened before they reach the log.

export const LOG_EVERY_MS = 60_000;
/** Keys remembered at most; the oldest is forgotten first. */
const MAX_KEYS = 1_000;
const MAX_ID_CHARS = 32;

/**
 * @param {{ everyMs?: number, now?: () => number }} [opts]
 * @returns {(key: string, write: () => void) => boolean} runs `write` unless `key` wrote
 *   within everyMs; true when it ran
 */
export function createLogLimiter({ everyMs = LOG_EVERY_MS, now = Date.now } = {}) {
  const last = new Map();
  return (key, write) => {
    const at = now();
    const previous = last.get(key);
    if (previous !== undefined && at - previous < everyMs) return false;
    last.delete(key);
    if (last.size >= MAX_KEYS) last.delete(last.keys().next().value);
    last.set(key, at);
    write();
    return true;
  };
}

/**
 * A device id fit for a log line: printable characters only, at most 32 of them.
 * @param {unknown} id @returns {string}
 */
export function shortId(id) {
  const clean = String(id ?? '').replace(/[^\x20-\x7e]/g, '?');
  return clean.length > MAX_ID_CHARS ? `${clean.slice(0, MAX_ID_CHARS)}…` : clean;
}
