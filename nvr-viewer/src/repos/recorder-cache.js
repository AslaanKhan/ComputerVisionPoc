// The Postgres recorder repository's read-through cache (spec §5.2): get(id) runs on every media
// request, so each process keeps what it read for a few seconds. Entries are keyed by public id and
// remember their org: a hit is only served to a scope that can see that org, so the cache never
// widens what row-level security allows. Any write through this process drops the whole cache; other
// processes see the change within the TTL (sessions are versioned by updatedAt besides).
// A read that was under way while a write cleared the cache may hold the row from before the write:
// each clear starts a new generation, and set() keeps nothing read in an earlier one.

export const RECORDER_CACHE_TTL_MS = 5_000;
const MAX_ENTRIES = 5_000;

/**
 * @param {{ ttlMs?: number, now?: () => number }} [opts]
 */
export function createRecorderCache({ ttlMs = RECORDER_CACHE_TTL_MS, now = Date.now } = {}) {
  /** @type {Map<string, { orgId: string, record: object, expires: number }>} */
  const entries = new Map();
  let generation = 0;

  return Object.freeze({
    /**
     * @param {string} publicId @param {readonly string[]} orgIds the scope's orgs
     * @returns {object|undefined} the record, or undefined on a miss
     */
    get(publicId, orgIds) {
      const hit = entries.get(publicId);
      if (!hit) return undefined;
      if (hit.expires <= now()) {
        entries.delete(publicId);
        return undefined;
      }
      return orgIds.includes(hit.orgId) ? hit.record : undefined;
    },
    /** The current generation: take it before reading, and give it to set(). */
    generation: () => generation,
    /**
     * @param {string} orgId @param {{ id: string }} record
     * @param {number} [readIn] the generation taken before the read; a record read before a clear is dropped
     */
    set(orgId, record, readIn = generation) {
      if (readIn !== generation) return;
      entries.delete(record.id);
      entries.set(record.id, { orgId, record, expires: now() + ttlMs });
      while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
    },
    clear() {
      generation += 1;
      entries.clear();
    },
  });
}
