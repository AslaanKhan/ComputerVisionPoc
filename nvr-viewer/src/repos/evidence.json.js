// Evidence pack records: "<id>.json" beside each pack's zip, the JSON evidence repository
// (user-management spec §5.2). Only the records are kept here; the zips stay files in the same
// folder (src/evidence/packs.js). Ids are checked against PACK_ID_RE before any path is built.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { PACK_ID_RE } from '../evidence/pack-id.js';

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
    const halfWritten = names.filter((n) => n.endsWith('.json.tmp'));
    await Promise.all(halfWritten.map((n) => fs.rm(path.join(dir, n), { force: true }).catch(() => undefined)));
    return records;
  }

  /** Writes one record whole (temp file + rename). */
  async function save(record) {
    const file = recordPath(record.id);
    const tmp = `${file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(record), { mode: 0o600 });
    await fs.rename(tmp, file);
  }

  const remove = (id) => fs.rm(recordPath(id), { force: true }).catch(() => undefined);

  return Object.freeze({ loadAll, save, remove });
}
