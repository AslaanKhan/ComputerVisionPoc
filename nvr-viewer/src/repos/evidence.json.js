// Evidence pack records: "<id>.json" beside each pack's zip, the JSON evidence repository
// (user-management spec §5.2). Only the records are kept here; the zips stay files in the same
// folder (src/evidence/packs.js). Ids are checked against PACK_ID_RE before any path is built.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { PACK_ID_RE } from '../evidence/pack-id.js';
import { TEMP_FILE_RE, writeJsonAtomic } from './json-file.js';

const RECORD_RE = /^(ev_.+)\.json$/;

/**
 * @param {{ dir: string, logger?: { warn: Function } }} deps
 * @returns {{ loadAll: () => Promise<object[]>, save: (record: { id: string }) => Promise<void>,
 *   remove: (id: string) => Promise<void> }}
 */
export function createEvidenceRecordsJson({ dir, logger = { warn() {} } }) {
  const recordPath = (id) => {
    if (!PACK_ID_RE.test(String(id))) throw new Error('Bad evidence pack id');
    return path.join(dir, `${id}.json`);
  };

  /** Every readable record, each with the id its file name gives; half-written records are removed. */
  async function loadAll() {
    await fs.mkdir(dir, { recursive: true });
    const names = await fs.readdir(dir);
    const records = [];
    for (const name of names) {
      const id = RECORD_RE.exec(name)?.[1];
      if (!id || !PACK_ID_RE.test(id)) continue;
      try {
        records.push({ ...JSON.parse(await fs.readFile(recordPath(id), 'utf8')), id });
      } catch (err) {
        logger.warn(`Evidence pack record ${name} could not be read: ${err.message}`);
      }
    }
    // Temp files a crash left: today's (writeJsonAtomic) and the older "<id>.json.tmp".
    const halfWritten = names.filter((n) => n.endsWith('.json.tmp') || (n.startsWith('ev_') && TEMP_FILE_RE.test(n)));
    await Promise.all(halfWritten.map((n) => fs.rm(path.join(dir, n), { force: true }).catch(() => undefined)));
    return records;
  }

  /** Writes one record whole (temp file + rename). */
  const save = async (record) => writeJsonAtomic(recordPath(record.id), record, { pretty: false });

  const remove = (id) => fs.rm(recordPath(id), { force: true }).catch(() => undefined);

  return Object.freeze({ loadAll, save, remove });
}
