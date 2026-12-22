// Tells when an exported recording is over although ffmpeg has not stopped by itself.
//
// An export reads a recording back from go2rtc (see clip-sources.js). When the recorder's playback
// reaches its end time the source ends, and go2rtc, which still has ffmpeg as a reader, opens the
// same source again: the recorder plays the same range once more, about every 25 s on a real
// Hikvision. ffmpeg's own limit (-t N) does not end it, because the first pass holds a frame less
// than N seconds of media, and the passes after it go back in time, which the MP4 muxer squeezes
// into the end of the file. So the export ran to its wall limit and saved the recording repeated.
//
// This reads ffmpeg's -progress reports and says "over" when
//   - "restarted": frames keep coming but the media time no longer moves (it went back), or
//   - "ended": the media time is within END_SLACK_SECS of the length asked for, and no frame
//     has come for END_IDLE_MS (the source finished; go2rtc has not opened it again yet).
// The caller then asks ffmpeg to finish the file ("q"), and goes on from reachedSecs() when the
// recording stopped well before its end (export-parts.js).

/** ffmpeg arguments for the reports this reads: key=value lines on stdout, four times a second. */
export const PROGRESS_ARGS = Object.freeze(['-progress', 'pipe:1', '-stats_period', '0.25']);
/** No new frame for this long, close to the end: the recording is over. */
export const END_IDLE_MS = 2_000;
/** "Close to the end": the stream starts at a keyframe, so it may hold a little less than asked. */
export const END_SLACK_SECS = 5;
/** Frames whose media time grows by less than this each (in microseconds) went back in time. */
const MIN_FRAME_US = 5_000;
/** This many such frames in a row: the source started over. */
const RESTART_FRAMES = 2;
/** A line longer than this is not one of ffmpeg's reports; the text kept is cut. */
const MAX_PENDING_CHARS = 4096;

/**
 * @param {{ maxSecs: number, onOver: (reason: 'restarted'|'ended') => void,
 *   setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout, idleMs?: number }} opts
 *   maxSecs: the length asked for; onOver is called at most once
 * @returns {{ feed: (chunk: Buffer|string) => void, close: () => void, reachedSecs: () => number }}
 */
export function createExportWatch({ maxSecs, onOver, setTimer = setTimeout, clearTimer = clearTimeout, idleMs = END_IDLE_MS }) {
  const nearEndUs = Math.max(0, maxSecs - Math.min(END_SLACK_SECS, maxSecs / 2)) * 1e6;
  let pending = '';
  let block = {};
  let frames = 0;
  let maxOutUs = null;
  let stuckFrames = 0;
  let idleTimer = null;
  let over = false;
  let closed = false;

  const stopIdle = () => { if (idleTimer !== null) clearTimer(idleTimer); idleTimer = null; };

  function finish(reason) {
    if (over || closed) return;
    over = true;
    stopIdle();
    onOver(reason);
  }

  const idleCheck = () => {
    idleTimer = null;
    if (maxOutUs !== null && maxOutUs >= nearEndUs) finish('ended');
  };

  /** One report: frames written so far and the media time reached. */
  function report(frame, outUs) {
    if (!Number.isInteger(frame) || frame <= frames) return;
    const added = frame - frames;
    frames = frame;
    if (Number.isFinite(outUs)) {
      if (maxOutUs !== null && outUs - maxOutUs < added * MIN_FRAME_US) stuckFrames += added;
      else stuckFrames = 0;
      maxOutUs = maxOutUs === null ? outUs : Math.max(maxOutUs, outUs);
    }
    if (stuckFrames >= RESTART_FRAMES) { finish('restarted'); return; }
    stopIdle();
    idleTimer = setTimer(idleCheck, idleMs);
  }

  /**
   * ffmpeg's last report: keeps the media time it gives (a fast download, a CP Plus minute in
   * 0.1 s, may have no earlier report with frames), then stops listening. It never ends the export.
   */
  function lastReport(outUs) {
    if (Number.isFinite(outUs)) maxOutUs = maxOutUs === null ? outUs : Math.max(maxOutUs, outUs);
    close();
  }

  function line(text) {
    const eq = text.indexOf('=');
    if (eq < 1) return;
    const key = text.slice(0, eq).trim();
    const value = text.slice(eq + 1).trim();
    if (key !== 'progress') { block[key] = value; return; }
    const frame = /^\d+$/.test(block.frame ?? '') ? Number(block.frame) : NaN;
    const outUs = /^-?\d+$/.test(block.out_time_us ?? '') ? Number(block.out_time_us) : NaN;
    block = {};
    if (value === 'end') { lastReport(outUs); return; }
    report(frame, outUs);
  }

  function close() {
    closed = true;
    stopIdle();
  }

  return Object.freeze({
    /** ffmpeg's stdout, in whatever pieces it arrives. */
    feed(chunk) {
      if (over || closed) return;
      pending += String(chunk);
      const lines = pending.split(/\r?\n/);
      pending = lines.pop().slice(-MAX_PENDING_CHARS);
      for (const text of lines) {
        line(text);
        if (over || closed) return;
      }
    },
    close,
    /** The media time written so far, in seconds (how much of the recording the file holds). */
    reachedSecs: () => (maxOutUs === null ? 0 : Math.max(0, maxOutUs) / 1e6),
  });
}
