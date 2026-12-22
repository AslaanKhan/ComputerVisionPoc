// In-memory cache of unwrapped org data keys (spec §3.10): an entry lives 10 minutes, so a deleted
// org's key (crypto-shredding) stops working within that time. Concurrent misses for the same key
// share one load; a failed load is not cached. The size is bounded; the oldest entry goes first.

export const DEK_CACHE_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_ENTRIES = 10_000;

/**
 * @typedef {import('node:crypto').KeyObject} KeyObject
 * @typedef {{
 *   getOrLoad: (orgId: string, version: number, load: () => Promise<KeyObject>) => Promise<KeyObject>,
 *   delete: (orgId: string, version: number) => void,
 *   clear: () => void,
 *   size: () => number,
 * }} DekCache
 */

/**
 * @param {{ ttlMs?: number, maxEntries?: number, now?: () => number }} [options]
 * @returns {DekCache}
 */
export function createDekCache({ ttlMs = DEK_CACHE_TTL_MS, maxEntries = DEFAULT_MAX_ENTRIES, now = Date.now } = {}) {
  /** @type {Map<string, { key: KeyObject, expires: number }>} insertion order = age */
  const entries = new Map();
  /** @type {Map<string, Promise<KeyObject>>} */
  const pending = new Map();
  const id = (orgId, version) => `${orgId}:${version}`;

  const store = (k, key) => {
    entries.delete(k);
    entries.set(k, { key, expires: now() + ttlMs });
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
  };

  const getOrLoad = (orgId, version, load) => {
    const k = id(orgId, version);
    const hit = entries.get(k);
    if (hit && hit.expires > now()) return Promise.resolve(hit.key);
    if (hit) entries.delete(k);
    if (!pending.has(k)) {
      const p = (async () => load())()
        .then((key) => { store(k, key); return key; })
        .finally(() => pending.delete(k));
      pending.set(k, p);
    }
    return pending.get(k);
  };

  return Object.freeze({
    getOrLoad,
    delete: (orgId, version) => { entries.delete(id(orgId, version)); },
    clear: () => entries.clear(),
    size: () => entries.size,
  });
}
