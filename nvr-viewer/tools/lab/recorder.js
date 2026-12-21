// Records cameras to disk while the lab server runs: per camera one live connection (feed.js)
// written into ~10-minute files (segment-file.js), each indexed in the findings database. A new
// file starts on a fresh connection opened shortly before the old one is closed, so every file
// begins with its own init segment and a keyframe. When the connection to the app drops or stalls
// (the SSH tunnel does that now and then) the file is finished and the camera reconnects, waiting
// 2 s, then 4, 8 … up to 60 s between tries.
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { openFeed, feedUrl } from './feed.js';
import { readBoxes, readFragment } from './fmp4.js';
import { openSegment } from './segment-file.js';
import { cameraDir, segmentName } from './video-files.js';

export const SEGMENT_MS = 10 * 60 * 1000;
export const MIN_BACKOFF_MS = 2000;
export const MAX_BACKOFF_MS = 60_000;
export const STABLE_MS = 60_000; // a connection that lasted this long resets the wait between tries
export const ROTATE_RETRY_MS = 30_000;

/** The wait before the next try: 2 s, then doubling up to 60 s. */
export const nextBackoff = (prev) => (prev ? Math.min(prev * 2, MAX_BACKOFF_MS) : MIN_BACKOFF_MS);

/** go2rtc's name for a camera's stream: main is "<no>01" and sub "<no>02" unless the app said otherwise. */
export function streamNameOf(camera, stream) {
  const id = camera.streams?.[stream] ?? `${camera.cameraNo}${stream === 'sub' ? '02' : '01'}`;
  return `nvr_${camera.nvrId}_${id}`;
}

/** Whether a message from the stream starts with a keyframe fragment. */
function startsWithKey(buf) {
  const moof = readBoxes(buf).find((b) => b.type === 'moof');
  return Boolean(moof && readFragment(buf, moof)?.isKey);
}

/** A free file name for `ms` in `dir` (adds -1, -2 … when two files start in the same second). */
function freeName(dir, ms) {
  for (let n = 0; n < 10; n += 1) {
    const name = segmentName(ms, n);
    if (!existsSync(path.join(dir, name))) return name;
  }
  throw new Error('Too many files started in the same second');
}

/** The row values for a finished file: wall-clock start and end, and the video length it holds. */
export function fileTimes({ firstAt, lastAt, durationMs }) {
  return { startedAt: firstAt, endedAt: Math.max(lastAt ?? firstAt, firstAt), mediaMs: durationMs || null };
}

/**
 * @param {{ videoDir: string, recordings: ReturnType<typeof import('./recordings-db.js').createRecordingsStore>,
 *   appBase: string, now?: () => number, timers?: typeof globalThis, WebSocketImpl?: typeof WebSocket,
 *   log?: (line: string) => void, segmentMs?: number }} ctx
 */
function createSession(camera, stream, ctx) {
  const key = `${camera.nvrId}:${camera.cameraNo}`;
  const dir = path.join(ctx.videoDir, cameraDir(key));
  const url = feedUrl(ctx.appBase, streamNameOf(camera, stream));
  const { now, timers } = ctx;
  const state = { state: 'starting', file: null, fileBytes: 0, bytes: 0, since: now(), lastError: null, lastDataAt: null, codec: null, width: null, height: null, files: 0 };
  let current = null;
  let next = null;
  let backoff = 0;
  let retryTimer = null;
  let rotateTimer = null;
  let stopped = false;
  let paused = false;
  const closing = new Set();

  function connect(role) {
    const slot = { feed: null, init: null, codec: null, seg: null, ready: null, held: [], rowId: null, file: null, openedAt: now(), firstAt: null, lastAt: null };
    slot.feed = openFeed({
      url, WebSocketImpl: ctx.WebSocketImpl, timers, now,
      onCodec: (c) => { slot.codec = c; },
      onInit: (buf) => { slot.init = buf; },
      onFragment: (buf) => onFragment(slot, buf),
      onClose: (reason) => onFeedClose(slot, reason),
    });
    if (role === 'next') next = slot;
    else current = slot;
    return slot;
  }

  function onFragment(slot, buf) {
    state.lastDataAt = now();
    if (slot.seg) return write(slot, buf);
    if (slot.ready) return slot.held.push(buf);
    if (!slot.init || !startsWithKey(buf)) return undefined; // wait for a keyframe to start the file on
    slot.held.push(buf);
    slot.ready = openFile(slot).catch((err) => {
      state.lastError = `Could not write the video file: ${err.message}`;
      ctx.log(`recorder ${key}: ${err.message}`);
      slot.feed.close();
    });
    return undefined;
  }

  function write(slot, buf) {
    slot.seg.append(buf);
    slot.lastAt = now();
    state.bytes += buf.length;
    if (slot === current) state.fileBytes = slot.seg.bytes;
  }

  async function openFile(slot) {
    mkdirSync(dir, { recursive: true });
    slot.firstAt = now();
    const name = freeName(dir, slot.firstAt);
    const seg = await openSegment(path.join(dir, name), slot.init);
    slot.file = `${cameraDir(key)}/${name}`;
    slot.rowId = ctx.recordings.add({ camera: key, startedAt: slot.firstAt, file: slot.file, codec: slot.codec, width: seg.info.width, height: seg.info.height });
    slot.seg = seg;
    for (const buf of slot.held.splice(0)) write(slot, buf);
    Object.assign(state, { codec: slot.codec, width: seg.info.width, height: seg.info.height, files: state.files + 1 });
    if (slot === next) promote(slot);
    else if (slot === current) began(slot);
  }

  function began(slot) {
    Object.assign(state, { state: 'recording', file: slot.file, fileBytes: slot.seg.bytes, lastError: null });
    timers.clearTimeout(rotateTimer);
    rotateTimer = timers.setTimeout(rotate, ctx.segmentMs);
  }

  /** The new connection has its first keyframe on disk: it takes over and the old one is closed. */
  function promote(slot) {
    const old = current;
    current = slot;
    next = null;
    began(slot);
    old?.feed.close();
  }

  function rotate() {
    if (stopped || paused || next || !current?.seg) return;
    connect('next');
  }

  function onFeedClose(slot, reason) {
    const finishing = finish(slot);
    closing.add(finishing);
    finishing.finally(() => closing.delete(finishing));
    if (slot === next) {
      next = null;
      ctx.log(`recorder ${key}: the connection for the next file ended (${reason}); trying again in ${ROTATE_RETRY_MS / 1000} s`);
      if (!stopped && !paused) rotateTimer = timers.setTimeout(rotate, ROTATE_RETRY_MS);
      return;
    }
    if (slot !== current) return; // an old connection handing over to a new one
    current = null;
    timers.clearTimeout(rotateTimer);
    if (stopped || paused) return;
    Object.assign(state, { state: 'waiting', file: null, fileBytes: 0, lastError: reason });
    const lasted = (slot.lastAt ?? slot.openedAt) - slot.openedAt;
    backoff = lasted >= STABLE_MS ? MIN_BACKOFF_MS : nextBackoff(backoff);
    state.retryAt = now() + backoff;
    retryTimer = timers.setTimeout(() => { if (!stopped && !paused) connect('current'); }, backoff);
  }

  async function finish(slot) {
    await slot.ready;
    if (!slot.seg) return;
    try {
      const { bytes, durationMs } = await slot.seg.close();
      ctx.recordings.finish(slot.rowId, { ...fileTimes({ firstAt: slot.firstAt, lastAt: slot.lastAt, durationMs }), bytes });
    } catch (err) {
      ctx.log(`recorder ${key}: could not finish ${slot.file}: ${err.message}`);
    }
  }

  async function halt(as) {
    timers.clearTimeout(retryTimer);
    timers.clearTimeout(rotateTimer);
    const slots = [current, next].filter(Boolean);
    current = null;
    next = null;
    for (const s of slots) s.feed.close();
    Object.assign(state, { state: as, file: null, fileBytes: 0 });
    await Promise.all([...closing]);
  }

  connect('current');
  return {
    key,
    stream,
    camera,
    stop: () => { stopped = true; return halt('stopped'); },
    pause: (reason) => { paused = true; return halt('paused').then(() => { state.lastError = reason; }); },
    resume: () => {
      if (!paused || stopped) return;
      paused = false;
      Object.assign(state, { state: 'starting', lastError: null });
      connect('current');
    },
    busyFiles: () => [current?.file, next?.file].filter(Boolean),
    status: () => ({ camera: key, name: camera.name ?? null, stream, ...state }),
  };
}

/**
 * @param {{ videoDir: string, recordings: object, appBase: string, now?: () => number, timers?: typeof globalThis,
 *   WebSocketImpl?: typeof WebSocket, log?: (line: string) => void, segmentMs?: number }} options
 */
export function createRecorder(options) {
  const ctx = { now: Date.now, timers: globalThis, WebSocketImpl: globalThis.WebSocket, log: () => {}, segmentMs: SEGMENT_MS, ...options };
  const sessions = new Map();
  let pausedFor = null;
  const keyOf = (camera) => `${camera.nvrId}:${camera.cameraNo}`;

  /** Starts recording a camera ({ nvrId, cameraNo, name?, streams? }); a camera already recording that stream is left alone. */
  async function startRecording(camera, { stream = 'main' } = {}) {
    const key = keyOf(camera);
    const old = sessions.get(key);
    if (old && old.stream === stream) return old.status();
    if (old) await stopRecording(camera);
    const session = createSession(camera, stream, ctx);
    sessions.set(key, session);
    if (pausedFor) await session.pause(pausedFor);
    return session.status();
  }

  async function stopRecording(camera) {
    const key = keyOf(camera);
    const session = sessions.get(key);
    sessions.delete(key);
    await session?.stop();
  }

  /** Stops every camera's recording until `resume()` (for a nearly full disk). */
  async function pauseAll(reason) {
    pausedFor = reason;
    await Promise.all([...sessions.values()].map((s) => s.pause(reason)));
  }

  function resumeAll() {
    pausedFor = null;
    for (const s of sessions.values()) s.resume();
  }

  return Object.freeze({
    startRecording,
    stopRecording,
    stopAll: () => Promise.all([...sessions.values()].map((s) => stopRecording(s.camera))),
    pauseAll,
    resumeAll,
    get paused() { return pausedFor; },
    recording: () => [...sessions.keys()],
    busyFiles: () => new Set([...sessions.values()].flatMap((s) => s.busyFiles())),
    status: () => [...sessions.values()].map((s) => s.status()),
  });
}
