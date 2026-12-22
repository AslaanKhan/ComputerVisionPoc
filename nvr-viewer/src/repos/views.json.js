// Saved views in views.json: the JSON view repository (user-management spec §5.2).
import { logger as defaultLogger } from '../logger.js';
import { parseStoredViews, stampViews } from '../views.js';
import { createJsonList } from './json-list.js';

/**
 * File-backed list of saved views, replaced as a whole. Writes are atomic (temp file +
 * rename) and queued so overlapping saves never interleave.
 * @param {string} filePath
 * @param {{ logger?: typeof defaultLogger, now?: () => string }} [opts]
 * @returns {Promise<import('./json-list.js').ListRepository<import('../views.js').View>>}
 */
export async function createViewsJson(filePath, { logger = defaultLogger, now = () => new Date().toISOString() } = {}) {
  return createJsonList({ filePath, key: 'views', label: 'Saved views', logger, parse: parseStoredViews, stamp: stampViews, now });
}
