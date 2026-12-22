// Maps PGlite (in-process Postgres, used by the tests) onto the small driver interface of tx.js.
// PGlite is one connection: transactions are serialised, so race tests need a real server (§14.1).
// PGlite's query() always uses the extended protocol, so one call can never run two statements.

/** @param {{ rows: any[], affectedRows?: number }} r */
const result = (r) => ({ rows: r.rows, rowCount: r.affectedRows ?? r.rows.length });

/** @param {{ query: Function }} target */
const queryable = (target) => ({
  query: async (sql, params = []) => result(await target.query(sql, params)),
});

/**
 * @param {import('@electric-sql/pglite').PGlite} pglite an open PGlite instance (the caller owns it)
 * @param {{ closeWithDb?: boolean }} [options] closeWithDb: close() also closes the PGlite instance
 * @returns {import('./tx.js').Driver}
 */
export function createPgliteDriver(pglite, { closeWithDb = false } = {}) {
  return Object.freeze({
    ...queryable(pglite),
    transaction: (fn) => pglite.transaction((tx) => fn(queryable(tx))),
    session: (fn) => fn({ ...queryable(pglite), exec: async (sql) => { await pglite.exec(sql); } }),
    close: async () => { if (closeWithDb) await pglite.close(); },
  });
}
