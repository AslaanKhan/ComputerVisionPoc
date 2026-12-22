// The JSON → Postgres migration (spec §5.3, §16.3), run by scripts/migrate-json-to-pg.js: today's data
// folder goes into the MoreYeahs org, kind by kind, each in its own transaction, then everything is read
// back and compared. The script owns the system capability and hands this module `inSystem`, a function
// that runs a callback in a system transaction (reason migrate-json).
import { fileURLToPath } from 'node:url';
import { checkSchema } from '../db/migrate.js';
import { readSources } from './sources.js';
import { ensureTargetOrg, TARGET_ORG } from './org.js';
import { legacyOverrides, writeLegacyOverrides } from './legacy-overrides.js';
import { importBookmarks, importClips, importList, importRecorders } from './import-rows.js';
import { importEvidence, importSettings, startStorageCounter } from './import-repos.js';
import { verifyMigration } from './verify.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../db/migrations', import.meta.url));

/** The kinds in the order they are reported. */
export const KINDS = Object.freeze([
  ['recorders', 'recorders'], ['liveAlerts', 'live alerts'], ['views', 'views'], ['tours', 'tours'], ['bookmarks', 'bookmarks'],
  ['clips', 'clips'], ['evidence', 'evidence'], ['settingsChanges', 'settings changes'], ['settingsSnapshots', 'settings snapshots'],
]);

/** What a dry run reports: how many of each kind the JSON files hold. */
export const jsonCounts = (s) => Object.freeze({
  recorders: s.recorders.length, liveAlerts: Object.keys(s.liveAlerts).length, views: s.views.items.length,
  tours: s.tours.items.length, bookmarks: s.bookmarks.length, clips: s.clips.length, evidence: s.evidence.length,
  settingsChanges: s.settings.reduce((n, x) => n + x.changes.length, 0),
  settingsSnapshots: s.settings.reduce((n, x) => n + x.snapshots.length, 0),
});

/** Writes every kind; returns the counts. */
async function importAll({ inSystem, db, orgKeys, target, sources }) {
  const devices = await importRecorders({ inSystem, orgKeys, target, records: sources.recorders, liveAlerts: sources.liveAlerts });
  const views = await importList({ inSystem, target, list: 'views', ...sources.views });
  const tours = await importList({ inSystem, target, list: 'tours', ...sources.tours });
  const bookmarks = await importBookmarks({ inSystem, target, bookmarks: sources.bookmarks });
  const clips = await importClips({ inSystem, target, clips: sources.clips });
  const evidence = await importEvidence({ inSystem, db, target, records: sources.evidence });
  const settings = await importSettings({ inSystem, db, orgKeys, target, settings: sources.settings });
  await startStorageCounter({ inSystem, target });
  return Object.freeze({
    recorders: devices.recorders, liveAlerts: devices.liveAlerts, views, tours, bookmarks, clips, evidence,
    settingsChanges: settings.changes, settingsSnapshots: settings.snapshots,
  });
}

/**
 * @param {{ inSystem: import('./import-rows.js').InSystem, db: import('../db/tx.js').Db, orgKeys: any,
 *   dataDir: string, clipsDir?: string, dryRun?: boolean, migrationsDir?: string,
 *   env?: Record<string, string|undefined>, now?: () => number }} io  env: the environment the app runs with (its legacy flags)
 * @returns {Promise<{ dryRun: true, found: Record<string, number>, overrides: string[] }
 *   | { dryRun: false, counts: Record<string, import('./import-rows.js').Count>, mismatches: import('./verify.js').Mismatch[],
 *       org: { created: boolean, ownerUserId: string|null }, overrides: string[] }>}
 */
export async function migrateJson({
  inSystem, db, orgKeys, dataDir, clipsDir, dryRun = false, migrationsDir = MIGRATIONS_DIR, env = {}, now = Date.now,
}) {
  await inSystem((q) => checkSchema(q, migrationsDir));
  const sources = await readSources({ dataDir, clipsDir });
  if (dryRun) {
    const planKey = (await inSystem((q) => q.query('select plan_key from app.orgs where slug = $1', [TARGET_ORG.slug]))).rows[0]?.plan_key;
    const overrides = legacyOverrides({ env, planKey: planKey ?? TARGET_ORG.plan, now: now() }).map((o) => o.featureKey);
    return { dryRun: true, found: jsonCounts(sources), overrides };
  }
  const org = await inSystem((q) => ensureTargetOrg(q, orgKeys));
  const overrides = await inSystem((q) => writeLegacyOverrides(q, { orgId: org.orgId, setBy: org.ownerUserId, env, now: now() }));
  const target = Object.freeze({ orgId: org.orgId, siteId: org.siteId });
  const counts = await importAll({ inSystem, db, orgKeys, target, sources });
  const mismatches = await verifyMigration({ db, orgKeys, orgId: org.orgId, sources });
  return { dryRun: false, counts, mismatches, org: { created: org.created, ownerUserId: org.ownerUserId }, overrides };
}
