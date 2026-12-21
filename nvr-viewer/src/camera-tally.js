// Camera counts the server already learned from camera lists it fetched for the page, so
// diagnostics can show a total without asking any recorder again.

/**
 * @returns {{ record: (nvrId: string, cameras: ReadonlyArray<{ online?: boolean|null }>) => void,
 *   forget: (nvrId: string) => void, summary: () => ({ total: number, online: number } | null) }}
 */
export function createCameraTally() {
  /** @type {Map<string, { total: number, online: number }>} */
  let counts = new Map();

  return Object.freeze({
    /** Stores the latest camera list result for one recorder. */
    record(nvrId, cameras) {
      const online = cameras.filter((c) => c.online === true).length;
      counts = new Map(counts).set(nvrId, Object.freeze({ total: cameras.length, online }));
    },

    /** Drops a removed recorder. */
    forget(nvrId) {
      if (!counts.has(nvrId)) return;
      const next = new Map(counts);
      next.delete(nvrId);
      counts = next;
    },

    /** Totals over every recorder seen so far, or null when no camera list was fetched yet. */
    summary() {
      if (!counts.size) return null;
      let total = 0;
      let online = 0;
      for (const c of counts.values()) { total += c.total; online += c.online; }
      return Object.freeze({ total, online });
    },
  });
}
