// What was asked for when a recording was saved, one "<clip id>.json" per export in its own folder:
// the JSON export-note repository (user-management spec §5.2; in Postgres these become columns of
// the clip). Ids are checked before any path is built.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { parseClipId } from '../clips/mp4-jobs.js';
import { cleanNote } from '../clips/export-notes.js';

const NOTE_RE = /^(.+)\.json$/;

/** @typedef {import('../clips/export-notes.js').ExportNote} ExportNote */

/**
 * @param {{ dir: string, logger?: { warn: Function } }} deps
 */
export function createExportNotesJson({ dir, logger = { warn() {} } }) {
  const fileOf = (id) => (parseClipId(id) ? path.join(dir, `${id}.json`) : null);

  /**
   * @param {string} id @param {ExportNote} raw
   * @param {{ onlyNew?: boolean }} [opts]  onlyNew: keep a note already there (it may already say how it ended)
   */
  async function note(id, raw, { onlyNew = false } = {}) {
    const file = fileOf(id);
    const value = cleanNote(raw);
    if (!file || !value) return false;
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(file, JSON.stringify(value), { mode: 0o600, flag: onlyNew ? 'wx' : 'w' });
      return true;
    } catch (err) {
      if (err.code === 'EEXIST') return false;
      logger.warn(`Could not note what was saved in ${id}: ${err.message}`);
      return false;
    }
  }

  /** @param {string} id @returns {Promise<ExportNote|null>} */
  async function read(id) {
    const file = fileOf(id);
    if (!file) return null;
    try { return cleanNote(JSON.parse(await fs.readFile(file, 'utf8'))); } catch { return null; }
  }

  /** @param {string} id */
  async function forget(id) {
    const file = fileOf(id);
    if (file) await fs.rm(file, { force: true }).catch(() => undefined);
  }

  /** Removes notes whose saved video is gone. @param {(id: string) => Promise<unknown>} exists */
  async function prune(exists) {
    let names = [];
    try { names = await fs.readdir(dir); } catch { return 0; }
    const ids = names.map((n) => NOTE_RE.exec(n)?.[1]).filter((id) => id && parseClipId(id));
    const gone = (await Promise.all(ids.map(async (id) => ((await exists(id)) ? null : id)))).filter(Boolean);
    await Promise.all(gone.map(forget));
    return gone.length;
  }

  /** The JSON files have no user accounts, so no saved recording has a known maker. */
  const madeBy = async () => [];

  return Object.freeze({ note, read, forget, prune, madeBy });
}
