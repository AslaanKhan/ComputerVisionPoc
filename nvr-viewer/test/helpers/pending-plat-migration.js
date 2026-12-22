// The schema change the PLAT lane needs, applied in its tests until the DB lane ships it as a migration
// (then this file and its calls go). Keep it in step with that migration.
//
//   - support_sessions.via: 'platform' (staff, §11) or 'integrator' (an integrator's own people entering a
//     customer org, T7.1);
//   - nvr_system may delete support sessions (the org purge, platform/org-deletion.js).
export const PENDING_PLAT_SQL = Object.freeze([
  `alter table app.support_sessions add column if not exists via text not null default 'platform'
     check (via in ('platform', 'integrator'))`,
  'grant delete on app.support_sessions to nvr_system',
]);

/** @param {{ admin: { query: (sql: string) => Promise<unknown> } }} t */
export async function applyPendingPlatMigration(t) {
  for (const sql of PENDING_PLAT_SQL) await t.admin.query(sql);
}
