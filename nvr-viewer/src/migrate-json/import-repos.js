// The records the migration writes through the Postgres repositories (spec §5.3), because they write
// them losslessly and the settings backups need the repository's encryption: evidence pack records and
// settings changes and snapshots. Only ids that are not there yet are written, so a second run adds
// nothing. Last, the org's storage counter starts at what its videos and packs take (spec §6.4).
import { createEvidencePg } from '../repos/evidence.pg.js';
import { createSettingsBackupsPg } from '../repos/settings-backups.pg.js';
import { countOf } from './import-rows.js';

/** @typedef {import('./import-rows.js').Count} Count @typedef {import('./import-rows.js').InSystem} InSystem */

/** The scope the repositories write MoreYeahs' rows with (no user: the migration). */
export const writeScopeOf = (orgId) => Object.freeze({ orgIds: Object.freeze([orgId]), writeOrgId: orgId, userId: null });

/**
 * @param {{ inSystem: InSystem, db: import('../db/tx.js').Db, target: { orgId: string }, records: Record<string, any>[] }} io
 * @returns {Promise<Count>}
 */
export async function importEvidence({ inSystem, db, target, records }) {
  const owners = new Map((await inSystem(async (q) => (await q.query(
    'select id, org_id from app.evidence_packs where id = any ($1::text[])', [records.map((r) => r.id)],
  )).rows)).map((r) => [r.id, r.org_id]));
  const repo = createEvidencePg({ db }).forScope(writeScopeOf(target.orgId));
  const fresh = records.filter((r) => !owners.has(r.id));
  for (const record of fresh) await repo.save(record);
  const already = records.filter((r) => owners.get(r.id) === target.orgId).length;
  return countOf(records.length, { added: fresh.length, already, otherOrg: records.length - fresh.length - already });
}

/** The ids of a recorder's rows in one settings table, or null when MoreYeahs has no such recorder. */
async function storedIds(inSystem, orgId, nvrId, table) {
  return inSystem(async (q) => {
    const rec = (await q.query('select id from app.recorders where org_id = $1 and public_id = $2', [orgId, nvrId])).rows[0];
    if (!rec) return null;
    return new Set((await q.query(`select id from ${table} where recorder_id = $1`, [rec.id])).rows.map((r) => r.id));
  });
}

/**
 * Changes go in oldest first, so they keep their order (the repository orders by when a change was saved).
 * @param {{ inSystem: InSystem, db: import('../db/tx.js').Db, orgKeys: any, target: { orgId: string },
 *   settings: import('./sources.js').SettingsSource[] }} io
 * @returns {Promise<{ changes: Count, snapshots: Count }>}
 */
export async function importSettings({ inSystem, db, orgKeys, target, settings }) {
  const repo = createSettingsBackupsPg({ db, orgKeys }).forScope(writeScopeOf(target.orgId));
  const tally = { changes: { inJson: 0, added: 0, already: 0, leftOut: 0 }, snapshots: { inJson: 0, added: 0, already: 0, leftOut: 0 } };
  for (const { nvrId, changes, snapshots } of settings) {
    tally.changes.inJson += changes.length;
    tally.snapshots.inJson += snapshots.length;
    const haveChanges = await storedIds(inSystem, target.orgId, nvrId, 'app.settings_changes');
    if (!haveChanges) {
      tally.changes.leftOut += changes.length;
      tally.snapshots.leftOut += snapshots.length;
      continue;
    }
    const haveSnapshots = await storedIds(inSystem, target.orgId, nvrId, 'app.settings_snapshots');
    for (const change of [...changes].reverse()) {
      if (haveChanges.has(change.id)) tally.changes.already += 1;
      else { await repo.saveChange(nvrId, change); tally.changes.added += 1; }
    }
    for (const snapshot of [...snapshots].reverse()) {
      if (haveSnapshots.has(snapshot.id)) tally.snapshots.already += 1;
      else { await repo.saveSnapshot(nvrId, snapshot); tally.snapshots.added += 1; }
    }
  }
  return { changes: countOf(tally.changes.inJson, tally.changes), snapshots: countOf(tally.snapshots.inJson, tally.snapshots) };
}

/**
 * Starts the org's storage counter at the bytes of its videos and packs, once (a later run keeps it,
 * since the app has counted from then on).
 * @param {{ inSystem: InSystem, target: { orgId: string } }} io @returns {Promise<boolean>} whether it was set now
 */
export async function startStorageCounter({ inSystem, target }) {
  return inSystem(async (q) => (await q.query(`insert into app.usage_counters (org_id, metric, period, value)
    select $1, 'storage_bytes', 'all',
      (select coalesce(sum(bytes), 0) from app.clips where org_id = $1 and deleted_at is null)
      + (select coalesce(sum(bytes), 0) from app.evidence_packs where org_id = $1 and deleted_at is null)
    on conflict do nothing`, [target.orgId])).rowCount > 0);
}
