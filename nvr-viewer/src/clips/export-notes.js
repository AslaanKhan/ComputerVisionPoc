// What was asked for when a recording was saved (camera, start, end, recorder name), kept in a
// small file per saved video so an evidence pack made later, even after a restart, can say it.
// One "<clip id>.json" per export in its own folder (src/repos/export-notes.json.js); this module
// holds what a note may contain.
import { CLOCK_RE } from '../recordings/clock.js';

export { createExportNotesJson as createExportNotes } from '../repos/export-notes.json.js';

const MAX_NAME_CHARS = 120;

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

