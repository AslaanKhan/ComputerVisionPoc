// How long live video takes to start, per stream: measured in the /media proxy (from the
// browser's connection to go2rtc's first video segment) and reported by the browser (from the
// tile's start to its first picture on screen, and how far behind the live edge it plays).
// Kept in memory only, a few samples per stream, for the technical tools and the log.
import { logger as defaultLogger } from '../logger.js';

/** A live stream name this app registers (nvr-service streamName); recordings are not timed. */
export const LIVE_STREAM_RE = /^nvr_[a-f0-9]{8}_\d{3,5}$/;
export const DEFAULT_KEEP = 20;
export const DEFAULT_MAX_STREAMS = 256;
/** Browser numbers above this are not believed (a tab asleep in the background, a broken clock). */
const MAX_REPORT_MS = 5 * 60_000;
const OPCODE_TEXT = 1;
const OPCODE_BINARY = 2;
/** go2rtc's MSE answer: codecs (text), then the init segment, then media segments (binary). */
const FIRST_MEDIA_BINARY = 2;

/**
 * Last value, median and 90th percentile (nearest rank) of a list, or null when it is empty.
 * @param {number[]} values  oldest first @returns {{ last: number, median: number, p90: number }|null}
 */
export function spread(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length / 2;
  const median = sorted.length % 2 ? sorted[Math.floor(mid)] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  const p90 = sorted[Math.max(0, Math.ceil(sorted.length * 0.9) - 1)];
  return Object.freeze({ last: values[values.length - 1], median, p90 });
}

const okMs = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_REPORT_MS;

/**
 * Checks a browser's report: { stream, firstFrameMs?, bufferMs? }, at least one number.
 * @param {unknown} body @returns {{ value?: { stream: string, firstFrameMs?: number, bufferMs?: number }, error?: string }}
 */
export function validateLiveReport(body) {
  if (!body || typeof body !== 'object') return { error: 'Send a stream name and a time.' };
  const { stream, firstFrameMs, bufferMs } = /** @type {Record<string, unknown>} */ (body);
  if (typeof stream !== 'string' || !LIVE_STREAM_RE.test(stream)) return { error: 'Unknown stream.' };
  if (firstFrameMs === undefined && bufferMs === undefined) return { error: 'Send firstFrameMs or bufferMs.' };
  if (firstFrameMs !== undefined && !okMs(firstFrameMs)) return { error: 'firstFrameMs must be 0 to 300000.' };
  if (bufferMs !== undefined && !okMs(bufferMs)) return { error: 'bufferMs must be 0 to 300000.' };
  const value = { stream };
  if (firstFrameMs !== undefined) value.firstFrameMs = Math.round(Number(firstFrameMs));
  if (bufferMs !== undefined) value.bufferMs = Math.round(Number(bufferMs));
  return { value: Object.freeze(value) };
}

/**
 * @param {{ now?: () => number, logger?: typeof defaultLogger, keep?: number, maxStreams?: number }} [opts]
 */
export function createLiveStats({
  now = Date.now, logger = defaultLogger, keep = DEFAULT_KEEP, maxStreams = DEFAULT_MAX_STREAMS,
} = {}) {
  /** name -> { server: number[], browser: number[], buffer: number[], failed, warmStarts, last, lastAt } */
  const streams = new Map();

  const entryOf = (name) => {
    let entry = streams.get(name);
    if (!entry) {
      entry = { server: [], browser: [], buffer: [], failed: 0, warmStarts: 0, last: null, lastAt: now() };
      streams.set(name, entry);
      if (streams.size > maxStreams) {
        const oldest = [...streams.entries()].sort((a, b) => a[1].lastAt - b[1].lastAt)[0][0];
        streams.delete(oldest);
      }
    }
    entry.lastAt = now();
    return entry;
  };

  const push = (list, value) => {
    list.push(value);
    if (list.length > keep) list.shift();
  };

  /**
   * Times one start through the proxy.
   * @param {string} name @param {{ warm?: boolean, startedAt?: number }} [opts]  warm: the stream was
   *   being kept running; startedAt: when the browser asked (default now)
   */
  function begin(name, { warm = false, startedAt = now() } = {}) {
    const marks = { answerMs: null, codecsMs: null };
    let binaries = 0;
    const tracker = {
      done: false,
      onStatus(status) {
        if (tracker.done) return;
        if (status !== 101) { finishFailed(`go2rtc refused it (${status || 'no answer'})`); return; }
        marks.answerMs = now() - startedAt;
      },
      onFrame(opcode) {
        if (tracker.done) return;
        if (opcode === OPCODE_TEXT && marks.codecsMs === null) marks.codecsMs = now() - startedAt;
        if (opcode !== OPCODE_BINARY) return;
        binaries += 1;
        if (binaries === FIRST_MEDIA_BINARY) finishVideo();
      },
      close() {
        if (!tracker.done) finishFailed(`no video after ${now() - startedAt} ms`);
      },
    };

    function finishVideo() {
      tracker.done = true;
      const ms = now() - startedAt;
      const entry = entryOf(name);
      push(entry.server, ms);
      if (warm) entry.warmStarts += 1;
      entry.last = Object.freeze({ firstVideoMs: ms, ...marks, warm, at: now() });
      const parts = [marks.answerMs !== null ? `go2rtc answered after ${marks.answerMs} ms` : null,
        marks.codecsMs !== null ? `codecs after ${marks.codecsMs} ms` : null].filter(Boolean).join(', ');
      logger.info(`Live start ${name}: first video after ${ms} ms${parts ? ` (${parts})` : ''}${warm ? ', kept warm' : ''}.`);
    }

    function finishFailed(why) {
      tracker.done = true;
      entryOf(name).failed += 1;
      logger.info(`Live start ${name}: ${why}.`);
    }

    return tracker;
  }

  return Object.freeze({
    begin,

    /** A browser's numbers for one stream (already checked by validateLiveReport). */
    report(name, { firstFrameMs, bufferMs }) {
      const entry = entryOf(name);
      if (firstFrameMs !== undefined) push(entry.browser, firstFrameMs);
      if (bufferMs !== undefined) push(entry.buffer, bufferMs);
    },

    /** Every stream timed lately, by name. */
    summary: () => [...streams.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([stream, e]) => Object.freeze({
      stream, starts: e.server.length, failed: e.failed, warmStarts: e.warmStarts,
      serverMs: spread(e.server), browserMs: spread(e.browser), bufferMs: spread(e.buffer), last: e.last, lastAt: e.lastAt,
    })),
  });
}
