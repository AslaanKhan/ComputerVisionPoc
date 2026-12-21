/**
 * Which cameras the user paused. A paused camera sends no video at all (no live stream, no
 * pictures), so the recorder's upload and the server go to the cameras still playing.
 * The list holds camera keys ("<recorderId>:<cameraNo>", see refKey). Nothing here touches the DOM.
 * @typedef {readonly string[]} PausedList
 */
import { refKey } from './wall.js';

const KEY = /^[a-f0-9]{8}:\d{1,3}$/;
/** Upper bound for what is read back from storage; far above any real wall. */
const MAX_PAUSED = 1024;

/**
 * The paused list read from storage: only well-formed camera keys, once each.
 * @param {unknown} raw @returns {PausedList}
 */
export function sanitizePaused(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return Object.freeze([...new Set(list.filter((k) => typeof k === 'string' && KEY.test(k)))].slice(0, MAX_PAUSED));
}

/** @param {PausedList} paused @param {{ nvrId: string, cameraNo: number }|null} ref @returns {boolean} */
export const isPaused = (paused, ref) => Boolean(ref) && paused.includes(refKey(ref));

/**
 * Pauses a playing camera, or plays a paused one.
 * @param {PausedList} paused @param {{ nvrId: string, cameraNo: number }} ref @returns {PausedList}
 */
export function togglePaused(paused, ref) {
  const key = refKey(ref);
  return Object.freeze(paused.includes(key) ? paused.filter((k) => k !== key) : [...paused, key]);
}

/**
 * Pauses every camera given (keeps the ones already paused).
 * @param {PausedList} paused @param {{ nvrId: string, cameraNo: number }[]} refs @returns {PausedList}
 */
export function withAllPaused(paused, refs) {
  return Object.freeze([...new Set([...paused, ...refs.map(refKey)])].slice(0, MAX_PAUSED));
}

/**
 * How many of the known cameras are paused, for the "Pause all / Play all" buttons.
 * @param {PausedList} paused @param {{ nvrId: string, cameraNo: number }[]} refs
 * @returns {{ paused: number, playing: number }}
 */
export function pauseSummary(paused, refs) {
  const set = new Set(paused);
  const count = refs.filter((ref) => set.has(refKey(ref))).length;
  return { paused: count, playing: refs.length - count };
}
