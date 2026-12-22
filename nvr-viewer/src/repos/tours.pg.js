// Wall tours in app.tours: the Postgres tour repository (spec §3.11, §5.2), a list saved as a whole
// with a version (pg-list.js). A tour's id is its slug.
import { parseStoredTours, stampTours } from '../tours.js';
import { fromJson } from './pg-common.js';
import { createPgList } from './pg-list.js';

/** @typedef {import('../tours.js').Tour} Tour */

/** Rows as tours, checked by the same rules as a save. @returns {readonly Tour[]} */
function toTours(rows) {
  const parsed = parseStoredTours(rows.map((r) => ({
    id: r.slug, name: r.name, secs: r.secs, skipOffline: r.skip_offline, steps: fromJson(r.steps),
    updatedAt: new Date(r.updated_at).toISOString(),
  })));
  if (!parsed.ok) throw new Error(`Wall tours in the database are damaged: ${parsed.reason}`);
  return parsed.value;
}

/** @type {import('./pg-list.js').ListTable<Tour>} */
const TOURS = Object.freeze({
  list: 'tours',
  table: 'app.tours',
  columns: Object.freeze(['name', 'secs', 'skip_offline', 'steps']),
  toRow: (t) => [t.name, t.secs, t.skipOffline, JSON.stringify(t.steps)],
  select: 'slug, name, secs, skip_offline, steps, updated_at',
  toItems: toTours,
  stamp: stampTours,
});

/**
 * @param {{ db: import('../db/tx.js').Db, now?: () => string }} deps now is for tests
 */
export const createToursPg = (deps) => createPgList(TOURS, deps);
