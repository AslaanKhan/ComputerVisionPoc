// A list saved as a whole, as rows of one table plus its version in app.org_list_versions (spec §3.11):
// the shared part of the Postgres view and tour repositories. forScope(scope) gives the JSON list's
// methods (list, version, replace), async.
//
// The list is the org's shared one (owner_user_id null); personal lists come with real users. Its org
// is the scope's write org, or for a read-only scope its active org (the first of orgIds, spec §4.2).
// A save locks the version row, so saves of one org take turns; rows are upserted by slug, so a saved
// item keeps its row id (share links point at it), and items left out are deleted. A list with a counted
// limit (views: limit.views) checks it in the save's transaction when the save adds items, after the
// items left out are deleted and before the new ones are inserted (src/tenancy/limits.js).
import { checkListVersion, FIRST_LIST_VERSION } from './list-version.js';
import { writeOrgOf } from './pg-common.js';
import { checkLimit } from '../tenancy/limits.js';

/**
 * @template T
 * @typedef {{
 *   list: 'views'|'tours', table: string,
 *   columns: readonly string[],            // the item columns besides org_id, slug, position, updated_*
 *   toRow: (item: T) => unknown[],         // values for `columns`, in order
 *   select: string,                        // the select list that toItems reads
 *   toItems: (rows: Record<string, any>[]) => readonly T[],
 *   stamp: (next: readonly T[], previous: readonly T[], nowIso: string) => readonly T[],
 *   limitKey?: string,                     // the counted limit that new items count against
 * }} ListTable
 */

/** The active org of a scope: where its list lives. */
const orgOf = (scope) => scope.writeOrgId || scope.orgIds?.[0] || null;

/**
 * @template T
 * @param {ListTable<T>} spec
 * @param {{ db: import('../db/tx.js').Db, now?: () => string }} deps
 */
export function createPgList(spec, { db, now = () => new Date().toISOString() }) {
  if (!db?.tenant) throw new TypeError(`the ${spec.list} repository needs db`);
  const { list: listName, table, columns } = spec;
  const readRows = async (q, org) => spec.toItems((await q.query(
    `select ${spec.select} from ${table} where org_id = $1 and owner_user_id is null order by position, slug`, [org],
  )).rows);
  const readVersion = async (q, org) => Number((await q.query(
    'select version from app.org_list_versions where org_id = $1 and list = $2', [org, listName],
  )).rows[0]?.version ?? FIRST_LIST_VERSION);

  const all = ['slug', ...columns, 'position', 'updated_by', 'updated_at'];
  const UPSERT = `insert into ${table} (org_id, ${all.join(', ')})
    values ($1, ${all.map((_, i) => `$${i + 2}`).join(', ')})
    on conflict (org_id, slug) do update set ${all.slice(1).map((c) => `${c} = excluded.${c}`).join(', ')}
    where ${table}.owner_user_id is null`;

  /** Locks the org's version row (made on first save) and answers the version. */
  const lockVersion = async (q, org) => {
    await q.query('insert into app.org_list_versions (org_id, list) values ($1, $2) on conflict do nothing', [org, listName]);
    return Number((await q.query(
      'select version from app.org_list_versions where org_id = $1 and list = $2 for update', [org, listName],
    )).rows[0].version);
  };

  /** Checks the counted limit for the items a save adds (none: nothing to check). */
  const checkAdded = async (q, org, previous, stamped, entitlements) => {
    if (!spec.limitKey) return;
    const before = new Set(previous.map((item) => item.id));
    const adding = stamped.filter((item) => !before.has(item.id)).length;
    if (adding === 0) return;
    if (!entitlements?.get) throw new TypeError(`adding ${listName} needs the org's entitlements (${spec.limitKey})`);
    await checkLimit(q, { orgId: org, key: spec.limitKey, entitlements, adding });
  };

  /**
   * @param {import('./pg-common.js').Scope} scope
   * @param {{ entitlements?: import('../features/entitlements.js').Entitlements }} [opts]
   *   entitlements: the write org's, from the request snapshot (for the counted limit)
   */
  const forScope = (scope, { entitlements: bound } = {}) => {
    const tx = (fn) => db.tenant(scope, fn);
    return Object.freeze({
      list: async () => {
        const org = orgOf(scope);
        return org ? tx((q) => readRows(q, org)) : Object.freeze([]);
      },
      version: async () => {
        const org = orgOf(scope);
        return org ? tx((q) => readVersion(q, org)) : FIRST_LIST_VERSION;
      },
      /**
       * @param {readonly T[]} next
       * @param {{ ifMatch?: number|null, entitlements?: import('../features/entitlements.js').Entitlements }} [opts]
       */
      replace: async (next, { ifMatch, entitlements = bound } = {}) => {
        const org = writeOrgOf(scope);
        return tx(async (q) => {
          const version = await lockVersion(q, org);
          checkListVersion(ifMatch, version);
          const previous = await readRows(q, org);
          const stamped = spec.stamp(next, previous, now());
          await q.query(`delete from ${table} where org_id = $1 and owner_user_id is null and not (slug = any ($2::text[]))`,
            [org, stamped.map((item) => item.id)]);
          await checkAdded(q, org, previous, stamped, entitlements);
          for (const [position, item] of stamped.entries()) {
            await q.query(UPSERT, [org, item.id, ...spec.toRow(item), position, scope.userId || null, item.updatedAt]);
          }
          await q.query('update app.org_list_versions set version = version + 1 where org_id = $1 and list = $2', [org, listName]);
          return stamped;
        });
      },
    });
  };

  return Object.freeze({ forScope });
}
