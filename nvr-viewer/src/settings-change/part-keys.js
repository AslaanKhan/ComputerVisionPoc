// Which part of a whole-settings backup (whole-backup.js) holds a field, so a restore can tell
// which single changes it wrote over: those are no longer undone on their own (engine.js).
import { CPPLUS_BACKUP_TABLES } from './cpplus-adapter.js';
import { CAMERA_DOCS, RECORDER_DOCS } from './hikvision-adapter.js';

const CPPLUS_CAMERA_TABLES = new Set(CPPLUS_BACKUP_TABLES.camera.map((t) => t.table));

/**
 * The backup part key of a field, as cpplusBackupItems / hikvisionBackupItems name it, or null.
 * @param {'cpplus'|'hikvision'} brand @param {import('./fields.js').Field} field @param {number} cameraNo
 * @returns {string|null}
 */
export function partKey(brand, field, cameraNo) {
  if (brand === 'cpplus' && field.cpplus) {
    const { table } = field.cpplus;
    return CPPLUS_CAMERA_TABLES.has(table) ? `${table}:${cameraNo}` : table;
  }
  if (brand === 'hikvision' && field.hikvision) {
    const path = field.hikvision.path(cameraNo);
    const recorder = RECORDER_DOCS.find((d) => d.path() === path);
    if (recorder) return recorder.key;
    const camera = CAMERA_DOCS.find((d) => d.path(cameraNo) === path);
    return camera ? `${camera.key}:${cameraNo}` : null;
  }
  return null;
}
