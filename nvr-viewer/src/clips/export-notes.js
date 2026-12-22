// What was asked for when a recording was saved (camera, start, end, recorder name), kept in a
// small file per saved video so an evidence pack made later, even after a restart, can say it.
// One "<clip id>.json" per export in its own folder; ids are checked before any path is built.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { parseClipId } from './mp4-jobs.js';
import { CLOCK_RE } from '../recordings/clock.js';

const MAX_NAME_CHARS = 120;
const NOTE_RE = /^(.+)\.json$/;

/**
 * @typedef {{ cameraNo: number, start: string, end: string, recorderName: string, containedSecs?: number, partial?: boolean,
 *   startedAt?: string }} ExportNote
 *   containedSecs / partial: how much the saved file holds, once it is finished (export-parts.js);
 *   startedAt: the recording time of the video's first picture, where the source says it (CP Plus)
 */

/** Keeps only the fields a note may hold, checked. @returns {ExportNote|null} */
export function cleanNote(raw) {
  const cameraNo = Number(raw?.cameraNo);
  if (!Number.isInteger(cameraNo) || cameraNo < 1 || cameraNo > 256) return null;
  if (!CLOCK_RE.test(String(raw?.start ?? '')) || !CLOCK_RE.test(String(raw?.end ?? ''))) return null;
  const recorderName = String(raw?.recorderName ?? '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, MAX_NAME_CHARS);
  const contained = Number(raw?.containedSecs);
  const done = Number.isFinite(contained) && contained >= 0 ? { containedSecs: contained, partial: raw?.partial === true } : {};
  const first = CLOCK_RE.test(String(raw?.startedAt ?? '')) ? { startedAt: raw.startedAt } : {};
  return Object.freeze({ cameraNo, start: raw.start, end: raw.end, recorderName, ...done, ...first });
}

/**
 * @param {{ dir: string, logger?: { warn: Function } }} deps
 */
export function createExportNotes({ dir, logger = { warn() {} } }) {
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

  return Object.freeze({ note, read, forget, prune });
}
