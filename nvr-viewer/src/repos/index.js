// The repositories: one interface per kind of saved data (user-management spec §5.2), in two
// implementations: JSON files (`*.json.js`) and Postgres (`*.pg.js`). Callers take their repositories
// from here, not from the stores' own modules.
//
// A Postgres repository is a root with forScope(scope): the methods a request uses, bound to what that
// request may see and change (spec §4.2). Its reads answer with promises, so callers await them; the
// JSON ones answer at once, and awaiting that is harmless. bindScope() gives every repository of a set
// for one scope (in M1, the legacy principal's org).
import { logger as defaultLogger } from '../logger.js';
import { NO_SEAL } from '../crypto/json-seal.js';
import { createRecordersJson } from './recorders.json.js';
import { createViewsJson } from './views.json.js';
import { createToursJson } from './tours.json.js';
import { createCameraAnglesJson } from './camera-angles.json.js';
import { createCameraAnglesPg } from './camera-angles.pg.js';
import { createBookmarksJson } from './bookmarks.json.js';
import { createExportNotesJson } from './export-notes.json.js';
import { createEvidenceRecordsJson } from './evidence.json.js';
import { createSettingsBackupsJson } from './settings-backups.json.js';
import { createLiveAlertsJson } from './live-alerts.json.js';

import { createRecordersPg } from './recorders.pg.js';
import { createCamerasPg } from './cameras.pg.js';
import { createViewsPg } from './views.pg.js';
import { createToursPg } from './tours.pg.js';
import { createBookmarksPg } from './bookmarks.pg.js';
import { createClipsPg } from './clips.pg.js';
import { createEvidencePg } from './evidence.pg.js';
import { createSettingsBackupsPg } from './settings-backups.pg.js';
import { createLiveAlertsPg } from './live-alerts.pg.js';

export {
  createRecordersJson, createViewsJson, createToursJson, createBookmarksJson, createExportNotesJson,
  createEvidenceRecordsJson, createSettingsBackupsJson, createLiveAlertsJson,
  createRecordersPg, createCamerasPg, createViewsPg, createToursPg, createBookmarksPg, createClipsPg,
  createEvidencePg, createSettingsBackupsPg, createLiveAlertsPg,
};

/**
 * The methods each repository offers, in every storage mode. The contract suites (test/contracts)
 * check each one's behaviour.
 */
export const REPOSITORY_METHODS = Object.freeze({
  recorders: Object.freeze([
    'list', 'get', 'add', 'update', 'pinTls', 'noteWaitingCertificate', 'forgetCertificate', 'remove',
    'byDevice', 'getByPublicId', 'allForKeySync', 'allForScheduler', 'forScope', 'onWrite',
  ]),
  views: Object.freeze(['list', 'version', 'replace', 'forScope']),
  tours: Object.freeze(['list', 'version', 'replace', 'forScope']),
  bookmarks: Object.freeze(['list', 'get', 'count', 'creatorOf', 'add', 'update', 'remove']),
  exportNotes: Object.freeze(['note', 'read', 'forget', 'prune', 'madeBy']),
  evidence: Object.freeze(['loadAll', 'save', 'remove']),
  settingsBackups: Object.freeze(['changes', 'saveChange', 'updateChange', 'change', 'saveSnapshot', 'snapshot', 'snapshots', 'forget']),
  liveAlerts: Object.freeze(['get', 'set', 'remove', 'enabled']),
  cameraAngles: Object.freeze(['get', 'set', 'remove']),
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
 *   settingsBackups: SettingsBackupRepository, cameraAngles: Awaited<ReturnType<typeof createCameraAnglesJson>> }} Repositories
 */

/**
 * @typedef {{ recorders: string, views: string, tours: string, bookmarks: string, exportNotesDir: string,
 *   evidenceDir: string, settingsBackupsDir: string, cameraAngles: string }} JsonFiles
 */

/**
 * Builds the JSON repositories (NVR_APP_STORAGE=json, the default) on today's files.
 * @param {{ files: JsonFiles, logger?: typeof defaultLogger, seal?: import('../crypto/json-seal.js').JsonSeal }} opts
 *   seal: encrypts recorder passwords and settings backups in the files (the desktop app); plain without it
 * @returns {Promise<Repositories>}
 */
export async function createJsonRepositories({ files, logger = defaultLogger, seal = NO_SEAL }) {
  const [recorders, views, tours, bookmarks, cameraAngles] = await Promise.all([
    createRecordersJson(files.recorders, { seal }),
    createViewsJson(files.views, { logger }),
    createToursJson(files.tours, { logger }),
    createBookmarksJson(files.bookmarks, { logger }),
    createCameraAnglesJson(files.cameraAngles, { logger }),
  ]);
  return Object.freeze({
    recorders, views, tours, bookmarks, cameraAngles,
    exportNotes: createExportNotesJson({ dir: files.exportNotesDir, logger }),
    evidence: createEvidenceRecordsJson({ dir: files.evidenceDir, logger }),
    settingsBackups: createSettingsBackupsJson(files.settingsBackupsDir, { seal }),
  });
}

/**
 * Builds the Postgres repositories (NVR_APP_STORAGE=postgres). Each is a root: forScope(scope) gives
 * the request-bound methods; the recorders root also has the system methods (byDevice, getByPublicId,
 * allForKeySync, allForScheduler, noteWaitingForDevice) and onWrite; the live-alerts root has enabledAcrossOrgs;
 * the cameras root has seenForDevice.
 * @param {{ db: import('../db/tx.js').Db, system: import('../db/tx.js').SystemDb,
 *   liveAlertsSystem?: import('../db/tx.js').SystemDb|null, camerasSystem?: import('../db/tx.js').SystemDb|null,
 *   orgKeys: import('../crypto/org-keys.js').OrgKeys, logger?: typeof defaultLogger }} deps
 *   system: systemFor('src/repos/recorders.pg.js'); liveAlertsSystem: systemFor('src/repos/live-alerts.pg.js')
 *   (without it enabledAcrossOrgs refuses); camerasSystem: systemFor('src/repos/cameras.pg.js'); all from the
 *   composition root
 */
export function createPgRepositories({ db, system, liveAlertsSystem = null, camerasSystem = null, orgKeys, logger = defaultLogger }) {
  return Object.freeze({
    recorders: createRecordersPg({ db, system, orgKeys }),
    cameras: createCamerasPg({ db, system: camerasSystem }),
    views: createViewsPg({ db }),
    tours: createToursPg({ db }),
    bookmarks: createBookmarksPg({ db }),
    exportNotes: createClipsPg({ db, logger }),
    evidence: createEvidencePg({ db }),
    settingsBackups: createSettingsBackupsPg({ db, orgKeys }),
    liveAlerts: createLiveAlertsPg({ db, system: liveAlertsSystem }),
    cameraAngles: createCameraAnglesPg({ db }),
  });
}

/**
 * Every repository of a set, bound to one scope: a repository with forScope is bound; one without (a
 * JSON repository with a single org) is used as it is. The entitlements are the write org's, from the
 * request snapshot (the legacy snapshot in legacy mode): creates check their counted limits with them.
 * @template {Record<string, any>} R
 * @param {R} repos @param {import('./pg-common.js').Scope} scope
 * @param {{ entitlements?: import('../features/entitlements.js').Entitlements }} [opts]
 * @returns {R}
 */
export function bindScope(repos, scope, { entitlements } = {}) {
  return /** @type {R} */ (Object.freeze(Object.fromEntries(Object.entries(repos)
    .map(([name, repo]) => [name, typeof repo?.forScope === 'function' ? repo.forScope(scope, { entitlements }) : repo]))));
}
