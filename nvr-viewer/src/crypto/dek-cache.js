// In-memory cache of unwrapped org data keys (spec §3.10): an entry lives 10 minutes, so a deleted
// org's key (crypto-shredding) stops working within that time. Concurrent misses for the same key
// share one load; a failed load is not cached. The size is bounded; the oldest entry goes first.
// delete() and clear() also win over a load already in flight: they drop it from `pending`, and a
// load stores its key only if it is still the pending load for that key (the promise itself is the
// generation token, so nothing grows with each delete). Otherwise a crypto-shredded key could come
// back for another 10 minutes. The caller that asked before the delete still gets its answer; it just
// isn't kept, and later callers load anew.

export const DEK_CACHE_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_ENTRIES = 10_000;

/**
 * @typedef {import('node:crypto').KeyObject} KeyObject
 * @typedef {{
 *   getOrLoad: (orgId: string, version: number, load: () => Promise<KeyObject>) => Promise<KeyObject>,
 *   delete: (orgId: string, version: number) => void,
 *   deleteOrg: (orgId: string) => void,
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

  const startLoad = (k, load) => {
    const isCurrent = () => pending.get(k) === p;
    const p = (async () => load())()
      .then((key) => { if (isCurrent()) store(k, key); return key; })
      .finally(() => { if (isCurrent()) pending.delete(k); });
    pending.set(k, p);
    return p;
  };

  const getOrLoad = (orgId, version, load) => {
    const k = id(orgId, version);
    const hit = entries.get(k);
    if (hit && hit.expires > now()) return Promise.resolve(hit.key);
    if (hit) entries.delete(k);
    return pending.get(k) ?? startLoad(k, load);
  };

  const remove = (orgId, version) => {
    const k = id(orgId, version);
    entries.delete(k);
    pending.delete(k);
  };

  /** Every version of one org (after a purge), loads in flight included. */
  const removeOrg = (orgId) => {
    const prefix = `${orgId}:`;
    for (const k of [...entries.keys()]) if (k.startsWith(prefix)) entries.delete(k);
    for (const k of [...pending.keys()]) if (k.startsWith(prefix)) pending.delete(k);
  };

  const clear = () => {
    entries.clear();
    pending.clear();
  };

  return Object.freeze({ getOrLoad, delete: remove, deleteOrg: removeOrg, clear, size: () => entries.size });
}
