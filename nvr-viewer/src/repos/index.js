// The repositories: one interface per kind of saved data (user-management spec §5.2). Today each is
// the JSON implementation; Postgres ones (`*.pg.js`) plug in behind the same method names later.
// Callers take their repositories from here, not from the stores' own modules.
import { logger as defaultLogger } from '../logger.js';
import { createRecordersJson } from './recorders.json.js';
import { createViewsJson } from './views.json.js';
import { createToursJson } from './tours.json.js';

export { createRecordersJson, createViewsJson, createToursJson };

/**
 * The methods each repository offers, in every storage mode. The contract suites (test/contracts)
 * check each one's behaviour.
 */
export const REPOSITORY_METHODS = Object.freeze({
  recorders: Object.freeze(['list', 'get', 'add', 'update', 'pinTls', 'noteWaitingCertificate', 'forgetCertificate', 'remove']),
  views: Object.freeze(['list', 'replace']),
  tours: Object.freeze(['list', 'replace']),
});

/**
 * @typedef {Awaited<ReturnType<typeof createRecordersJson>>} RecorderRepository
 * @typedef {Awaited<ReturnType<typeof createViewsJson>>} ViewRepository
 * @typedef {Awaited<ReturnType<typeof createToursJson>>} TourRepository
 * @typedef {{ recorders: RecorderRepository, views: ViewRepository, tours: TourRepository }} Repositories
 */

/**
 * Builds the JSON repositories (NVR_APP_STORAGE=json, the default) on today's files.
 * @param {{ files: { recorders: string, views: string, tours: string }, logger?: typeof defaultLogger }} opts
 * @returns {Promise<Repositories>}
 */
export async function createJsonRepositories({ files, logger = defaultLogger }) {
  const [recorders, views, tours] = await Promise.all([
    createRecordersJson(files.recorders),
    createViewsJson(files.views, { logger }),
    createToursJson(files.tours, { logger }),
  ]);
  return Object.freeze({ recorders, views, tours });
}
