// The Postgres recorder repository's read-through cache (spec §5.2): get(id) runs on every media
// request, so each process keeps what it read for a few seconds. Entries are keyed by public id and
// remember their org: a hit is only served to a scope that can see that org, so the cache never
// widens what row-level security allows. Any write through this process drops the whole cache; other
// processes see the change within the TTL (sessions are versioned by updatedAt besides).

export const RECORDER_CACHE_TTL_MS = 5_000;
const MAX_ENTRIES = 5_000;

/**
 * @param {{ ttlMs?: number, now?: () => number }} [opts]
 */
export function createRecorderCache({ ttlMs = RECORDER_CACHE_TTL_MS, now = Date.now } = {}) {
  /** @type {Map<string, { orgId: string, record: object, expires: number }>} */
  const entries = new Map();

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
    /** @param {string} orgId @param {{ id: string }} record */
    set(orgId, record) {
      entries.delete(record.id);
      entries.set(record.id, { orgId, record, expires: now() + ttlMs });
      while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
    },
    clear: () => entries.clear(),
  });
}
