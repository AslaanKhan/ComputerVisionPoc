// Wall tours in tours.json: the JSON tour repository (user-management spec §5.2).
import { logger as defaultLogger } from '../logger.js';
import { parseStoredTours, stampTours } from '../tours.js';
import { createJsonList } from './json-list.js';

/**
 * File-backed list of tours, replaced as a whole. Writes are atomic (temp file + rename) and
 * queued so overlapping saves never interleave.
 * @param {string} filePath
 * @param {{ logger?: typeof defaultLogger, now?: () => string }} [opts]
 * @returns {Promise<import('./json-list.js').ListRepository<import('../tours.js').Tour>>}
 */
export async function createToursJson(filePath, { logger = defaultLogger, now = () => new Date().toISOString() } = {}) {
  return createJsonList({ filePath, key: 'tours', label: 'Wall tours', logger, parse: parseStoredTours, stamp: stampTours, now });
}
