// Runs every repository contract suite (test/contracts) against the JSON repositories, each on a
// fresh temp folder. The Postgres repositories will run the same suites on PGlite.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createBookmarksJson, createEvidenceRecordsJson, createExportNotesJson, createLiveAlertsJson, createRecordersJson,
  createSettingsBackupsJson, createToursJson, createViewsJson,
} from '../src/repos/index.js';
import { recordersContract } from './contracts/recorders.contract.js';
import { viewsContract } from './contracts/views.contract.js';
import { toursContract } from './contracts/tours.contract.js';
import { bookmarksContract } from './contracts/bookmarks.contract.js';
import { exportNotesContract } from './contracts/export-notes.contract.js';
import { evidenceContract } from './contracts/evidence.contract.js';
import { settingsBackupsContract } from './contracts/settings-backups.contract.js';
import { liveAlertsContract } from './contracts/live-alerts.contract.js';
import { cameraAnglesContract } from './contracts/camera-angles.contract.js';
import { createCameraAnglesJson } from '../src/repos/camera-angles.json.js';

const silent = { info() {}, warn() {}, error() {} };

/**
 * A factory for one JSON repository: a fresh temp folder, and `open` building the repository on it.
 * @param {(dir: string, opts: { now?: () => string }) => Promise<object>|object} build
 * @returns {import('./contracts/harness.js').RepoFactory}
 */
const jsonFactory = (build) => async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-contract-'));
  return {
    open: async (opts = {}) => build(dir, opts),
    close: () => rm(dir, { recursive: true, force: true }),
  };
};
const withClock = (opts) => (opts.now ? { now: opts.now } : {});

recordersContract('JSON', jsonFactory((dir) => createRecordersJson(path.join(dir, 'nvrs.json'))));
viewsContract('JSON', jsonFactory((dir, opts) => createViewsJson(path.join(dir, 'views.json'), { logger: silent, ...withClock(opts) })));
toursContract('JSON', jsonFactory((dir, opts) => createToursJson(path.join(dir, 'tours.json'), { logger: silent, ...withClock(opts) })));
bookmarksContract('JSON', jsonFactory((dir, opts) => createBookmarksJson(path.join(dir, 'bookmarks.json'), { logger: silent, ...withClock(opts) })));
exportNotesContract('JSON', jsonFactory((dir) => createExportNotesJson({ dir: path.join(dir, 'export-notes'), logger: silent })));
evidenceContract('JSON', jsonFactory((dir) => createEvidenceRecordsJson({ dir, logger: silent })));
settingsBackupsContract('JSON', jsonFactory((dir) => createSettingsBackupsJson(dir)));
liveAlertsContract('JSON', jsonFactory((dir) => createLiveAlertsJson(path.join(dir, 'live-alerts.json'))));
cameraAnglesContract('JSON', jsonFactory((dir) => createCameraAnglesJson(path.join(dir, 'camera-angles.json'), { logger: silent })));
