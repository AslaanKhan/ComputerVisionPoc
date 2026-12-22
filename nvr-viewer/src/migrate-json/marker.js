// The marker the JSON → Postgres migration leaves in the data folder (spec §5.3 step 6): the time and
// the counts, nothing else. The JSON files themselves are never changed. If the app starts in JSON mode
// and finds the marker, it warns loudly: anything written in Postgres mode since then is not in the
// JSON files (server.js calls warnIfMigrated in JSON mode).
import { promises as fs } from 'node:fs';
import path from 'node:path';

export const MARKER_NAME = 'MIGRATED_TO_PG';

/**
 * @param {string} dataDir @param {{ at: string, counts: Record<string, unknown> }} content
 */
export async function writeMarker(dataDir, content) {
  await fs.writeFile(path.join(dataDir, MARKER_NAME), `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Warns when the data folder was migrated to Postgres.
 * @param {string} dataDir @param {{ warn: (message: string) => void }} logger
 * @returns {Promise<boolean>} whether the marker is there
 */
export async function warnIfMigrated(dataDir, logger) {
  let text;
  try {
    text = await fs.readFile(path.join(dataDir, MARKER_NAME), 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
  let at = 'an unknown time';
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed?.at === 'string' && Number.isFinite(Date.parse(parsed.at))) at = parsed.at;
  } catch { /* a damaged marker still means the data was migrated */ }
  logger.warn(`WARNING: this data folder was migrated to Postgres at ${at} (${MARKER_NAME}). The app is running in JSON mode, `
    + 'so anything saved in Postgres mode since then is NOT here. Set NVR_APP_STORAGE=postgres unless you are rolling back on purpose.');
  return true;
}
