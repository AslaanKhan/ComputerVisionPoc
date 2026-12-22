// The repositories: one interface per kind of saved data (user-management spec §5.2). Today each is
// the JSON implementation; Postgres ones (`*.pg.js`) plug in behind the same method names later.
// Callers take their repositories from here, not from the stores' own modules.
import { logger as defaultLogger } from '../logger.js';
import { createRecordersJson } from './recorders.json.js';
import { createViewsJson } from './views.json.js';
import { createToursJson } from './tours.json.js';
import { createBookmarksJson } from './bookmarks.json.js';
import { createExportNotesJson } from './export-notes.json.js';
import { createEvidenceRecordsJson } from './evidence.json.js';
import { createSettingsBackupsJson } from './settings-backups.json.js';
import { createLiveAlertsJson } from './live-alerts.json.js';

export {
  createRecordersJson, createViewsJson, createToursJson, createBookmarksJson, createExportNotesJson,
  createEvidenceRecordsJson, createSettingsBackupsJson, createLiveAlertsJson,
};

/**
 * The methods each repository offers, in every storage mode. The contract suites (test/contracts)
 * check each one's behaviour.
 */
export const REPOSITORY_METHODS = Object.freeze({
  recorders: Object.freeze([
    'list', 'get', 'add', 'update', 'pinTls', 'noteWaitingCertificate', 'forgetCertificate', 'remove',
    'byDevice', 'allForKeySync', 'allForScheduler', 'forScope',
  ]),
  views: Object.freeze(['list', 'replace']),
  tours: Object.freeze(['list', 'replace']),
  bookmarks: Object.freeze(['list', 'get', 'count', 'add', 'update', 'remove']),
  exportNotes: Object.freeze(['note', 'read', 'forget', 'prune']),
  evidence: Object.freeze(['loadAll', 'save', 'remove']),
  settingsBackups: Object.freeze(['changes', 'saveChange', 'updateChange', 'change', 'saveSnapshot', 'snapshot', 'snapshots', 'forget']),
  liveAlerts: Object.freeze(['get', 'set', 'remove', 'enabled']),
});

/**
 * Repositories not built by createJsonRepositories: their owner opens them only when its feature is
 * on (live alerts need the ISUP gateway; a damaged live-alerts.json must not stop an app without it).
 */
export const OPENED_ON_DEMAND = Object.freeze(['liveAlerts']);

/**
 * @typedef {Awaited<ReturnType<typeof createRecordersJson>>} RecorderRepository
 * @typedef {Awaited<ReturnType<typeof createViewsJson>>} ViewRepository
 * @typedef {Awaited<ReturnType<typeof createToursJson>>} TourRepository
 * @typedef {Awaited<ReturnType<typeof createBookmarksJson>>} BookmarkRepository
 * @typedef {ReturnType<typeof createExportNotesJson>} ExportNoteRepository
 * @typedef {ReturnType<typeof createEvidenceRecordsJson>} EvidenceRepository
 * @typedef {ReturnType<typeof createSettingsBackupsJson>} SettingsBackupRepository
 * @typedef {Awaited<ReturnType<typeof createLiveAlertsJson>>} LiveAlertRepository
 * @typedef {{ recorders: RecorderRepository, views: ViewRepository, tours: TourRepository,
 *   bookmarks: BookmarkRepository, exportNotes: ExportNoteRepository, evidence: EvidenceRepository,
 *   settingsBackups: SettingsBackupRepository }} Repositories
 */

/**
 * @typedef {{ recorders: string, views: string, tours: string, bookmarks: string, exportNotesDir: string,
 *   evidenceDir: string, settingsBackupsDir: string }} JsonFiles
 */

/**
 * Builds the JSON repositories (NVR_APP_STORAGE=json, the default) on today's files.
 * @param {{ files: JsonFiles, logger?: typeof defaultLogger }} opts
 * @returns {Promise<Repositories>}
 */
export async function createJsonRepositories({ files, logger = defaultLogger }) {
  const [recorders, views, tours, bookmarks] = await Promise.all([
    createRecordersJson(files.recorders),
    createViewsJson(files.views, { logger }),
    createToursJson(files.tours, { logger }),
    createBookmarksJson(files.bookmarks, { logger }),
  ]);
  return Object.freeze({
    recorders, views, tours, bookmarks,
    exportNotes: createExportNotesJson({ dir: files.exportNotesDir, logger }),
    evidence: createEvidenceRecordsJson({ dir: files.evidenceDir, logger }),
    settingsBackups: createSettingsBackupsJson(files.settingsBackupsDir),
  });
}
