// The policy snapshot cache (spec §8.4, T3.2): an LRU of snapshots keyed by (principal, org). Every
// request checks the versions the snapshot was built from with ONE query (snapshot.js#readVersions);
// if any differs, the snapshot is rebuilt. So a revoked grant, a removed member, an edited role, a new
// override, a plan change or a kill switch takes effect on the next request, on every process, with no
// pub/sub. A snapshot older than 60 s is rebuilt regardless, which bounds anything a trigger missed and
// time-based effects such as overrides that expire.

/** @typedef {import('./snapshot-build.js').SnapshotVersions} SnapshotVersions */
/** @typedef {{ snapshot: import('./can.js').PolicySnapshot, versions: SnapshotVersions }} Built */

export const DEFAULT_MAX_ENTRIES = 5000;
export const DEFAULT_MAX_AGE_MS = 60_000;

/**
 * @param {SnapshotVersions} a
 * @param {SnapshotVersions} b
 * @returns {boolean}
 */
export function sameVersions(a, b) {
  if (a.platform !== b.platform || a.user !== b.user) return false;
  const keys = Object.keys(a.orgs);
  return keys.length === Object.keys(b.orgs).length && keys.every((id) => a.orgs[id] === b.orgs[id]);
}

/**
 * @param {{
 *   load: (input: { orgId: string, userId: string|null, now: number }) => Promise<Built>,
 *   fetchVersions: (orgIds: string[], userId: string|null) => Promise<SnapshotVersions>,
 *   maxEntries?: number, maxAgeMs?: number, clock?: () => number,
 * }} options  load: snapshot.js#loadSnapshot bound to the db; fetchVersions: snapshot.js#fetchVersions.
 */
export function createSnapshotCache({ load, fetchVersions, maxEntries = DEFAULT_MAX_ENTRIES,
  maxAgeMs = DEFAULT_MAX_AGE_MS, clock = Date.now }) {
  /** @type {Map<string, Built & { builtAt: number }>} insertion order = least recently used first */
  const entries = new Map();
  /** @type {Map<string, Promise<Built>>} */
  const pending = new Map();

  function remember(key, entry) {
    entries.delete(key);
    entries.set(key, entry);
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
  }

  async function build(key, orgId, userId) {
    const now = clock();
    const built = await load({ orgId, userId, now });
    remember(key, { ...built, builtAt: now });
    return built;
  }

  async function lookup(key, orgId, userId) {
    const entry = entries.get(key);
    if (entry && clock() - entry.builtAt < maxAgeMs) {
      const current = await fetchVersions(Object.keys(entry.versions.orgs), userId);
      if (sameVersions(entry.versions, current)) {
        remember(key, entry);
        return entry;
      }
    }
    entries.delete(key);
    return build(key, orgId, userId);
  }

  /**
   * The snapshot with the versions it was built from (for the X-Nvr-Policy header, capabilities.js).
   * @param {{ principalKey: string, orgId: string, userId: string|null }} input  principalKey: 'user:<id>',
   *   'support:<id>', 'key:<id>' or 'link:<id>'; userId: the subject user (the target of an impersonation)
   * @returns {Promise<Built>}
   */
  function getBuilt({ principalKey, orgId, userId }) {
    const key = `${principalKey}|${orgId}`;
    const inFlight = pending.get(key);
    if (inFlight) return inFlight;
    const promise = lookup(key, orgId, userId).finally(() => pending.delete(key));
    pending.set(key, promise);
    return promise;
  }

  return Object.freeze({
    getBuilt,
    /**
     * @param {Parameters<typeof getBuilt>[0]} input
     * @returns {Promise<import('./can.js').PolicySnapshot>}
     */
    get: async (input) => (await getBuilt(input)).snapshot,
    clear() { entries.clear(); },
    get size() { return entries.size; },
  });
}
