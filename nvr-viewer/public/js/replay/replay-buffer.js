// A rolling buffer of the live video a tile already receives, for "replay the last 30 / 60 s".
// It keeps the init segment and whole keyframe groups (a keyframe and the frames after it), so
// any kept group can start a replay. Old groups are dropped once the newer ones cover the time
// asked for, or when the buffer is over its byte budget. Pure: no DOM, no timers.
import { isInitSegment, readFragment, readInit } from './fmp4.js';

/** The longest replay offered; a little more is kept so a whole keyframe group covers it. */
export const REPLAY_KEEP_SECS = 60;

/**
 * @typedef {{ mime: string, init: Uint8Array, chunks: Uint8Array[], startAt: number, endAt: number,
 *   seconds: number, short: boolean }} ReplaySnapshot
 *   startAt/endAt: the video's own times (seconds) where the replay starts and the buffer ends;
 *   short: the buffer holds less than was asked for.
 * @typedef {{ start: number, end: number, chunks: Uint8Array[], bytes: number }} Group
 */

/**
 * @param {{ keepSecs?: number }} [opts]
 */
export function createReplayBuffer({ keepSecs = REPLAY_KEEP_SECS } = {}) {
  let mime = '';
  let init = null;
  let initInfo = null;
  /** @type {Group[]} */
  let groups = [];
  let bytes = 0;

  const lastEnd = () => (groups.length ? groups[groups.length - 1].end : 0);

  function reset() {
    groups = [];
    bytes = init ? init.byteLength : 0;
  }

  /** Drops the oldest groups that are no longer needed, or that do not fit in `maxBytes`. */
  function trim(maxBytes) {
    while (groups.length > 1 && lastEnd() - groups[1].start >= keepSecs) bytes -= groups.shift().bytes;
    while (groups.length > 1 && bytes > maxBytes) bytes -= groups.shift().bytes;
    if (groups.length === 1 && bytes > maxBytes) reset(); // one group alone is too big: start again at the next keyframe
  }

  function addFragment(chunk, maxBytes) {
    const info = readFragment(chunk, initInfo);
    const current = groups[groups.length - 1];
    if (info.hasVideo && info.isKey && info.time !== null) {
      groups = [...groups, { start: info.time, end: info.time, chunks: [chunk], bytes: chunk.byteLength }];
    } else if (current) {
      current.chunks.push(chunk);
      current.bytes += chunk.byteLength;
      if (info.hasVideo && info.time !== null && info.time > current.end) current.end = info.time;
    } else {
      return; // nothing to decode from until the first keyframe
    }
    bytes += chunk.byteLength;
    trim(maxBytes);
  }

  return Object.freeze({
    /** The MIME type with codecs that the player was given (go2rtc's "mse" message). @param {string} value */
    setMime(value) { mime = String(value ?? ''); },
    /**
     * Takes one binary message of the stream: an init segment or a fragment.
     * @param {Uint8Array} chunk @param {{ maxBytes: number }} limits
     */
    push(chunk, { maxBytes }) {
      if (!chunk?.byteLength) return;
      if (isInitSegment(chunk)) {
        init = chunk;
        initInfo = readInit(chunk);
        reset();
        return;
      }
      if (init && initInfo) addFragment(chunk, maxBytes);
    },
    /**
     * The last `secs` seconds (or as much as is kept), ready to play; null when nothing can play.
     * @param {number} secs @returns {ReplaySnapshot|null}
     */
    snapshot(secs) {
      if (!init || !mime || !groups.length) return null;
      const endAt = lastEnd();
      const target = endAt - secs;
      let from = 0;
      groups.forEach((g, i) => { if (g.start <= target) from = i; });
      const startAt = Math.max(groups[from].start, target);
      if (endAt - startAt <= 0) return null;
      const chunks = groups.slice(from).flatMap((g) => g.chunks);
      return { mime, init, chunks, startAt, endAt, seconds: endAt - startAt, short: endAt - startAt < secs - 1 };
    },
    /** What the buffer holds now. @returns {{ bytes: number, seconds: number }} */
    stats: () => ({ bytes, seconds: groups.length ? lastEnd() - groups[0].start : 0 }),
    /** Forgets everything (the stream closed). */
    clear() { mime = ''; init = null; initInfo = null; groups = []; bytes = 0; },
  });
}
