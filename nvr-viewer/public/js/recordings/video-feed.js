// Feeds a <video> with a recording that keeps coming (GET recordings/video), a little ahead of what it
// shows. The video's own time is the recorder's clock (less a fixed base), so any moment that is here is
// one seek away and a gap in the recording is a gap in the video.
import { firstBoxType, readBoxes, readFragment, readInit } from '../replay/fmp4.js';
import { joinBytes } from '../replay/replay-mse.js';
import { readCodecs } from './mp4-codecs.js';

/** The video's time 0 lies this long before the first moment played, so skipping back stays above it. */
const BASE_SECS = 86_400;
/** Kept behind what is shown, for skips back; and how much more than that before it is dropped. */
const KEEP_BEHIND_SECS = 90;
const TRIM_SLACK_SECS = 30;
/** Read ahead: this much, and more at a higher speed; never more than MAX_AHEAD_BYTES. */
const AHEAD_SECS = 40;
const MAX_AHEAD_SECS = 240;
const MAX_AHEAD_BYTES = 48 * 1024 * 1024;
const WAIT_MS = 200;
/** Two stretches this close are one (a picture's length and rounding). */
const JOIN_SECS = 0.25;
/** An answer asked from this close after the last one's end goes on from it. */
const EDGE_SECS = 1.5;

const mediaSourceClass = () => globalThis.ManagedMediaSource ?? globalThis.MediaSource;
/** Whether this browser can be fed at all. */
export const canFeed = () => Boolean(mediaSourceClass()?.isTypeSupported && globalThis.ReadableStream);

export class UnplayableError extends Error {}

/** How far ahead of the picture is read at a speed. @param {number} rate */
export const aheadSecs = (rate) => Math.min(MAX_AHEAD_SECS, AHEAD_SECS * Math.max(1, rate));

/**
 * The end of what plays on from `at` without a hole; `at` itself when nothing is there.
 * @param {[number, number][]} ranges @param {number} at
 */
export function playsUntil(ranges, at) {
  return ranges.reduce((end, [a, b]) => (a <= end + JOIN_SECS && b > end ? b : end), at);
}
/** Where the next stretch after a hole at `at` starts; null when there is none. */
export const nextStretch = (ranges, at) => ranges.find(([a]) => a > at)?.[0] ?? null;

/** Seconds of video there are after `at`, holes left out. */
export const secondsAfter = (ranges, at) => ranges.reduce((sum, [a, b]) => sum + Math.max(0, b - Math.max(a, at)), 0);

/** Whether one answer of the server went over the hole after `end`: then nothing was recorded there. */
export const isGap = (seen, end, next) => seen.some((s) => s.from <= end + EDGE_SECS && s.to >= next - JOIN_SECS);

/**
 * How far everything recorded from `at` on is here (holes where nothing was recorded are no end).
 * @param {[number, number][]} ranges @param {{ from: number, to: number }[]} seen  each answer's reach
 * @param {number} at
 */
export function wholeUntil(ranges, seen, at) {
  const end = playsUntil(ranges, at);
  const next = nextStretch(ranges, end + JOIN_SECS);
  return next !== null && isGap(seen, end, next) ? wholeUntil(ranges, seen, next) : end;
}

/** The whole boxes at the start of `bytes`, and what is left of a box still coming. */
function splitWhole(bytes) {
  const last = readBoxes(bytes).filter((b) => b.type !== 'moof').at(-1); // a fragment is a moof and its mdat
  const end = last ? last.start + last.size : 0;
  return { whole: bytes.subarray(0, end), rest: bytes.slice(end) };
}

/** The time of the last fragment in `bytes`, or null. */
function lastTime(bytes, init) {
  const moof = readBoxes(bytes).filter((b) => b.type === 'moof').at(-1);
  return moof ? readFragment(bytes.subarray(moof.start, moof.start + moof.size), init).time : null;
}

/**
 * @param {HTMLVideoElement} video
 * @param {{ open: (from: number, signal: AbortSignal) => Promise<{ start: number, body: ReadableStream<Uint8Array> }>,
 *   from: number, rate: () => number, onStart: (secs: number, info: { hasSound: boolean }) => void,
 *   onEnd: (secs: number|null) => void, onError: (err: Error) => void }} deps  times are clock seconds
 *   from: the first moment that will be played; onStart: a stretch began to come in (its first picture's time);
 *   onEnd: the server sent all it has (the last moment here; null: nothing came)
 */
export function createFeed(video, { open, from, rate, onStart, onEnd, onError }) {
  const base = Math.floor(from) - BASE_SECS;
  const source = new (mediaSourceClass())();
  const url = URL.createObjectURL(source);
  let buffer = null;
  let mime = '';
  let isClosed = false;
  let current = null; // { abort, from, to }: the answer coming in, and the media times it reaches over
  let seen = [];
  let queue = new Promise((resolve) => { source.addEventListener('sourceopen', resolve, { once: true }); });
  video.disableRemotePlayback = true; // asked for by ManagedMediaSource (iPhone)
  video.src = url;

  const ranges = () => {
    try { return Array.from({ length: video.buffered.length }, (_, i) => [video.buffered.start(i), video.buffered.end(i)]); } catch { return []; }
  };
  const ahead = () => playsUntil(ranges(), video.currentTime) - video.currentTime;

  /** One change of the buffer at a time. */
  function change(act) {
    const step = queue.then(() => new Promise((resolve, reject) => {
      if (isClosed || source.readyState === 'closed') { resolve(); return; }
      const done = () => { buffer?.removeEventListener('updateend', done); resolve(); };
      try {
        act();
        if (!buffer?.updating) { resolve(); return; }
        buffer.addEventListener('updateend', done);
      } catch (err) { reject(err); }
    }));
    queue = step.catch(() => undefined);
    return step;
  }
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

  /** Drops what was shown long ago. @param {number} keep seconds behind the picture that stay */
  async function trim(keep = KEEP_BEHIND_SECS, slack = TRIM_SLACK_SECS) {
    const first = ranges()[0]?.[0];
    const to = video.currentTime - keep;
    if (!buffer || first === undefined || to - first < slack || to <= 0) return;
    await change(() => buffer.remove(0, to)).catch(() => undefined);
  }

  async function append(bytes, signal) {
    while (!signal.aborted && !isClosed) {
      try {
        await change(() => { if (!signal.aborted) buffer.appendBuffer(bytes); });
        return;
      } catch (err) {
        if (err.name !== 'QuotaExceededError') throw err;
        // The browser's own limit: less behind, and wait until some of what is here has been shown.
        await trim(10, 1);
        await sleep(WAIT_MS * 2);
      }
    }
  }

  /** The first boxes, as far as needed to know what this is and at what time it starts. */
  async function readHead(reader) {
    let bytes = new Uint8Array(0);
    for (;;) {
      const boxes = readBoxes(bytes);
      const moov = boxes.find((b) => b.type === 'moov');
      if (moov && boxes.some((b) => b.type === 'moof')) {
        const init = bytes.slice(0, moov.start + moov.size);
        const info = readInit(init);
        const rest = bytes.slice(init.length);
        return { init, info, rest, firstTime: readFragment(rest, info).time ?? 0 };
      }
      const { done, value } = await reader.read();
      if (done) return null;
      bytes = joinBytes(bytes, [value]);
      if (firstBoxType(bytes) && firstBoxType(bytes) !== 'ftyp') throw new UnplayableError('not an MP4');
    }
  }

  function prepare(codecs, offset) {
    return change(() => {
      if (!buffer) {
        buffer = source.addSourceBuffer(codecs.mime);
        buffer.mode = 'segments';
        // An iPhone may take back what is ahead of the picture: then every hole is missing video again.
        buffer.addEventListener('bufferedchange', (e) => {
          const gone = e.removedRanges;
          if (gone?.length && gone.end(gone.length - 1) > video.currentTime) seen = [];
        });
        if (Number.isNaN(source.duration)) source.duration = Infinity;
      } else {
        buffer.abort(); // a fragment cut short by a seek is forgotten
        if (codecs.mime !== mime) buffer.changeType(codecs.mime);
      }
      mime = codecs.mime;
      buffer.timestampOffset = offset;
    });
  }

  /** Waits while enough of this answer is here: by time, and by its own size per second. */
  async function pace(answer, startedAt, size) {
    const perSec = size / Math.max(1, answer.to - startedAt);
    const isEnough = () => {
      const here = secondsAfter(ranges(), Math.max(startedAt, video.currentTime)) - secondsAfter(ranges(), answer.to + JOIN_SECS);
      return here > aheadSecs(rate()) || here * perSec > MAX_AHEAD_BYTES;
    };
    while (!answer.abort.signal.aborted && isEnough()) await sleep(WAIT_MS);
  }

  async function run(start, answer) {
    const { signal } = answer.abort;
    const opened = await open(start, signal);
    const reader = opened.body.getReader();
    signal.addEventListener('abort', () => { reader.cancel().catch(() => undefined); }, { once: true });
    const head = await readHead(reader);
    if (signal.aborted) return;
    if (!head) { onEnd(null); return; }
    const codecs = readCodecs(head.init);
    if (!codecs || !mediaSourceClass().isTypeSupported(codecs.mime)) throw new UnplayableError(codecs?.mime ?? 'no video');
    const offset = opened.start - base - head.firstTime;
    const startedAt = opened.start - base;
    await prepare(codecs, offset);
    await append(codecs.init, signal);
    let size = 0;
    let isStarted = false;
    let left = head.rest;
    seen = [...seen, answer];
    answer.from = Math.min(answer.from, startedAt);
    for (;;) {
      const { whole, rest } = splitWhole(left);
      left = rest;
      if (whole.length) {
        await append(whole, signal);
        if (signal.aborted) return;
        size += whole.length;
        answer.to = Math.max(answer.to, (lastTime(whole, head.info) ?? 0) + offset);
        if (!isStarted) { isStarted = true; onStart(opened.start, { hasSound: codecs.hasSound }); }
        await pace(answer, startedAt, size);
      }
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      if (done) break;
      left = joinBytes(left, [value]);
    }
    onEnd(base + playsUntil(ranges(), startedAt));
  }

  return Object.freeze({
    /**
     * Brings the recording in from `secs` on, instead of what was coming in.
     * @param {number} [after]  where the last answer ended, when this one goes on from it: nothing was
     *   recorded in between
     */
    start(secs, after = secs) {
      current?.abort.abort();
      const answer = { abort: new AbortController(), from: after - base, to: -Infinity };
      current = answer;
      run(secs, answer).then(() => { if (current === answer) current = null; }, (err) => {
        if (answer.abort.signal.aborted || isClosed) return;
        current = null;
        answer.abort.abort();
        onError(err);
      });
    },
    /** Stops bringing in; what is here stays. */
    halt() { current?.abort.abort(); current = null; },
    isComing: () => current !== null,
    toMedia: (secs) => secs - base,
    toClock: (time) => base + time,
    /** Whether a moment is here, with a little after it. */
    has: (secs) => { const at = secs - base; return at > 0 && playsUntil(ranges(), at) - at > JOIN_SECS; },
    /** Whether it can go back to there at all (else a new feed is needed). */
    reaches: (secs) => secs - base > 0,
    ahead,
    /** Seconds of video from the picture to `edge`. @param {number} edge a clock second */
    aheadTo: (edge) => secondsAfter(ranges(), video.currentTime) - secondsAfter(ranges(), edge - base),
    /** Up to where the recording is here without anything missing (a clock second). */
    edge: () => base + wholeUntil(ranges(), seen, video.currentTime),
    /** Whether what is coming in goes on from there. @param {number} edge a clock second */
    isComingFrom: (edge) => current !== null && current.from <= edge - base + EDGE_SECS && current.to < edge - base + EDGE_SECS,
    /** Where the picture goes on over a time without recording; null: not at one (or what follows is missing). */
    overGap() {
      const end = playsUntil(ranges(), video.currentTime);
      const next = nextStretch(ranges(), end + JOIN_SECS);
      return next !== null && isGap(seen, end, next) ? next : null;
    },
    trim,
    close() {
      isClosed = true;
      current?.abort.abort();
      current = null;
      URL.revokeObjectURL(url);
      video.removeAttribute('src');
      video.load(); // frees its memory now
    },
  });
}
