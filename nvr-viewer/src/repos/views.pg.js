// Saved views in app.views: the Postgres view repository (spec §3.11, §5.2), a list saved as a whole
// with a version (pg-list.js). A view's id is its slug; its row id stays across saves.
import { parseStoredViews, stampViews } from '../views.js';
import { fromJson } from './pg-common.js';
import { createPgList } from './pg-list.js';

/** @typedef {import('../views.js').View} View */

/** Rows as views, checked by the same rules as a save. @returns {readonly View[]} */
function toViews(rows) {
  const items = rows.map((r) => {
    const shape = r.shape === null ? null : JSON.parse(r.shape); // a preset id is a JSON string
    return {
      id: r.slug, name: r.name, layout: r.layout, ...(shape === null ? {} : { shape }), ...(r.focus ? { focus: true } : {}),
      tiles: fromJson(r.tiles), updatedAt: new Date(r.updated_at).toISOString(),
    };
  });
  const parsed = parseStoredViews(items);
  if (!parsed.ok) throw new Error(`Saved views in the database are damaged: ${parsed.reason}`);
  return parsed.value;
}

/** @type {import('./pg-list.js').ListTable<View>} */
const VIEWS = Object.freeze({
  list: 'views',
  table: 'app.views',
  columns: Object.freeze(['name', 'layout', 'shape', 'focus', 'tiles']),
  toRow: (v) => [v.name, v.layout, v.shape === undefined ? null : JSON.stringify(v.shape), v.focus === true, JSON.stringify(v.tiles)],
  select: 'slug, name, layout, shape::text as shape, focus, tiles, updated_at',
  toItems: toViews,
  stamp: stampViews,
  limitKey: 'limit.views',
});

/**
 * @param {{ db: import('../db/tx.js').Db, now?: () => string }} deps now is for tests
 */
export const createViewsPg = (deps) => createPgList(VIEWS, deps);
