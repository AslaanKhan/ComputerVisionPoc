// Video saved as MP4 files on this server with ffmpeg, without re-encoding the picture (stream
// copy): clips recorded from live video and recordings exported from a recorder. One job is one
// ffmpeg run that writes "<id>.mp4.part"; when ffmpeg ends cleanly the file becomes "<id>.mp4".
// Ids are checked against one pattern before any path is built, so no request can name another file.
// Limits (jobs at once, files kept, bytes kept, free disk) are checked with a place reserved
// before the first await, so starts that arrive together cannot all slip past them.
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { redactUrls } from '../media/go2rtc.js';
import { PROGRESS_ARGS, createExportWatch } from './export-watch.js';
import { isPartial, joinParts, nextPart } from './export-parts.js';

/** <kind>_<recorder id>_<stream id or camera no>_<YYYYMMDDTHHMMSS>_<6 hex>. */
export const CLIP_ID_RE = /^(?<kind>live|rec)_(?<nvrId>[a-f0-9]{8})_(?<source>\d{1,5})_(?<stamp>\d{8}T\d{6})_(?<tag>[a-f0-9]{6})$/;
export const MAX_ACTIVE_JOBS = 4;
export const MAX_KEPT_FILES = 200;
const GB = 1024 ** 3;
/** Saved videos may use at most this many bytes in all (see NVR_APP_CLIPS_MAX_GB). */
export const MAX_KEPT_BYTES = 20 * GB;
/** A new video is refused when the disk has less than this free. */
export const MIN_FREE_BYTES = GB;
/** After "q", ffmpeg gets this long to finish the file before it is stopped hard. */
export const STOP_GRACE_MS = 8_000;
/**
 * A recording that is over (export-watch.js) gets this long to finish after "q". ffmpeg 5.1 reads
 * "q" only between packets, so while the source is silent it waits for the next packet or for its
 * input's 30 s socket timeout (clip-sources.js); either way it then ends cleanly.
 */
export const END_GRACE_MS = 40_000;
const PROBE_TIMEOUT_MS = 10_000;
/** A failed ffmpeg check is tried again after this long (it may have been installed since). */
const PROBE_RETRY_MS = 60_000;
const ERROR_TAIL_CHARS = 600;
const RECENT_FAILURES = 20;

export const FFMPEG_MISSING = 'Saving video needs ffmpeg on the server, and it was not found. Ask your installer to add it (or set NVR_APP_FFMPEG).';

/** A refusal the web layer turns into a plain answer (see clip-routes.js). */
export class ClipError extends Error {
  /** @param {'UNAVAILABLE'|'BUSY'|'LIMIT'|'NOT_FOUND'|'VALIDATION'} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'ClipError';
    this.code = code;
  }
}

/** @param {unknown} id @returns {{ kind: string, nvrId: string, source: number, stamp: string }|null} */
export function parseClipId(id) {
  const g = CLIP_ID_RE.exec(String(id ?? ''))?.groups;
  return g ? Object.freeze({ kind: g.kind, nvrId: g.nvrId, source: Number(g.source), stamp: g.stamp }) : null;
}

/** @returns {string} a new id; throws when a part does not fit the pattern */
export function makeClipId(kind, nvrId, source, stamp, tag = randomBytes(3).toString('hex')) {
  const id = `${kind}_${nvrId}_${source}_${stamp}_${tag}`;
  if (!CLIP_ID_RE.test(id)) throw new ClipError('VALIDATION', 'That video cannot be saved under this name.');
  return id;
}

/**
 * ffmpeg output options: the first picture track copied as it is, sound (if any) as AAC (MP4 does
 * not take the cameras' G.711), at most `maxSecs` long, index at the front so it plays at once.
 * @param {number} maxSecs @param {string} output @returns {string[]}
 */
export function mp4OutputArgs(maxSecs, output) {
  return [
    '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '64k',
    '-t', String(Math.max(1, Math.round(maxSecs))), '-movflags', '+faststart', '-f', 'mp4', '-y', output,
  ];
}

const isFileId = (name) => name.endsWith('.mp4') && CLIP_ID_RE.test(name.slice(0, -4));
const PART = '.mp4.part';
const isPartName = (name) => name.endsWith(PART) && CLIP_ID_RE.test(name.slice(0, -PART.length));
/** A finished part of an export saved in parts ("<id>.piece<n>.mp4", export-parts.js), and its join list. */
const PIECE_RE = /^(?<id>.+)\.(?:piece\d{1,2}\.mp4|parts\.txt)$/;
const isPieceName = (name) => CLIP_ID_RE.test(PIECE_RE.exec(name)?.groups.id ?? '');
const gbText = (bytes) => `${Math.round((bytes / GB) * 10) / 10} GB`;

/**
 * @param {{ dir: string, ffmpegBin: string, spawnFn?: typeof nodeSpawn, maxActive?: number,
 *   maxKept?: number, maxBytes?: number, minFreeBytes?: number, statfsFn?: typeof fs.statfs,
 *   graceMs?: number, endGraceMs?: number, logger?: { warn: Function, info?: Function },
 *   now?: () => number, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} deps
 *   Half-written files left by a crash ("<id>.mp4.part") are removed when it is created.
 */
export function createMp4Jobs({
  dir, ffmpegBin, spawnFn = nodeSpawn, maxActive = MAX_ACTIVE_JOBS, maxKept = MAX_KEPT_FILES,
  maxBytes = MAX_KEPT_BYTES, minFreeBytes = MIN_FREE_BYTES, statfsFn = fs.statfs,
  graceMs = STOP_GRACE_MS, endGraceMs = END_GRACE_MS, logger = { warn() {} }, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  /** id -> running (or just finished) job */
  const jobs = new Map();
  /** Starts let in (a place held) that have not reached ffmpeg yet. */
  let reserved = 0;
  /** id -> what went wrong, for the most recent failures */
  const failures = new Map();
  /** id -> how recent exports ended (parts, how much arrived), kept while this server runs */
  const finished = new Map();
  let probe = null; // { at, result: Promise<{ available, reason }> }

  const partPath = (id) => path.join(dir, `${id}.mp4.part`);
  const finalPath = (id) => path.join(dir, `${id}.mp4`);
  const pieceName = (id, n) => `${id}.piece${n}.mp4`;

  /** Runs "ffmpeg -version" once to learn whether ffmpeg is there. */
  function checkFfmpeg() {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawnFn(ffmpegBin, ['-hide_banner', '-version'], { stdio: 'ignore', windowsHide: true });
      } catch {
        resolve({ available: false, reason: FFMPEG_MISSING });
        return;
      }
      const timer = setTimer(() => { child.kill?.('SIGKILL'); resolve({ available: false, reason: FFMPEG_MISSING }); }, PROBE_TIMEOUT_MS);
      child.on('error', () => { clearTimer(timer); resolve({ available: false, reason: FFMPEG_MISSING }); });
      child.on('exit', (code) => { clearTimer(timer); resolve(code === 0 ? { available: true, reason: '' } : { available: false, reason: FFMPEG_MISSING }); });
    });
  }

  /** Whether video can be saved here (ffmpeg found). Never throws. */
  async function available() {
    if (probe) {
      const known = await probe.result;
      if (known.available || now() - probe.at < PROBE_RETRY_MS) return known;
    }
    probe = { at: now(), result: checkFfmpeg() };
    return probe.result;
  }

  /** Seconds of the recording an export holds so far (null for live clips: they are not watched). */
  const receivedOf = (job) => (job.watchEnd ? Math.round((job.offsetSecs + (job.lastReached ?? job.watch?.reachedSecs() ?? 0)) * 10) / 10 : null);

  const view = (job) => Object.freeze({
    id: job.id, kind: job.kind, nvrId: job.nvrId, source: job.source, state: job.state,
    startedAt: job.startedAt, endedAt: job.endedAt ?? null, maxSecs: job.maxSecs, size: job.size ?? 0,
    error: job.error ?? '', meta: job.meta,
    // Exports: how much has arrived (progress), in how many parts, and whether it is short of the end.
    ...(job.watchEnd ? { receivedSecs: receivedOf(job), parts: job.pieces.length + 1, partial: job.partial ?? false } : {}),
  });

  async function statOf(file) {
    try { return await fs.stat(file); } catch { return null; }
  }
  const fileSize = async (file) => (await statOf(file))?.size ?? 0;

  function rememberFinished(job) {
    finished.set(job.id, view(job));
    if (finished.size > MAX_KEPT_FILES) finished.delete(finished.keys().next().value);
  }

  function rememberFailure(job) {
    failures.set(job.id, view(job));
    if (failures.size > RECENT_FAILURES) failures.delete(failures.keys().next().value);
  }

  const removePieces = (job) => Promise.all([...job.pieces.map((p) => p.name), `${job.id}.parts.txt`]
    .map((n) => fs.rm(path.join(dir, n), { force: true }).catch(() => undefined)));

  /** Joins an export's parts (the last one still at "<id>.mp4.part" when it ended cleanly) into the file. */
  async function joinPieces(job, lastIsGood) {
    if (lastIsGood) {
      const name = pieceName(job.id, job.pieces.length + 1);
      await fs.rename(partPath(job.id), path.join(dir, name));
      job.pieces.push({ name, cutSecs: null });
    } else {
      await fs.rm(partPath(job.id), { force: true }).catch(() => undefined);
    }
    try {
      await joinParts({ ffmpegBin, dir, id: job.id, parts: job.pieces, output: partPath(job.id), spawnFn, setTimer, clearTimer });
    } finally {
      await removePieces(job);
    }
  }

  /** ffmpeg has ended for good: keep the file when it finished cleanly, otherwise throw the pieces away. */
  async function finish(job, code, stderrTail) {
    const lastIsGood = code === 0 && (await fileSize(partPath(job.id))) > 0;
    job.lastReached = lastIsGood ? job.watch?.reachedSecs() ?? 0 : 0;
    job.endedAt = now();
    try {
      if (job.pieces.length) await joinPieces(job, lastIsGood);
      const size = await fileSize(partPath(job.id));
      if (!size || (!lastIsGood && !job.pieces.length)) throw Object.assign(new Error('nothing to keep'), { empty: size === 0 });
      await fs.rename(partPath(job.id), finalPath(job.id));
      Object.assign(job, { state: 'done', size, partial: job.watchEnd ? isPartial(receivedOf(job), job.maxSecs) : false });
    } catch (err) {
      await fs.rm(partPath(job.id), { force: true }).catch(() => undefined);
      const nothing = err.empty ? 'No video arrived' : 'The video stopped before it could be saved';
      Object.assign(job, { state: 'failed', error: `${nothing}. Try again in a moment.` });
      const detail = stderrTail.trim() ? `ffmpeg ended (code ${code}): ${redactUrls(stderrTail.trim())}` : err.message;
      logger.warn(`Saving ${job.id} failed: ${redactUrls(detail)}`);
    }
    jobs.delete(job.id);
    if (job.state === 'failed') rememberFailure(job);
    else if (job.watchEnd) rememberFinished(job);
    await Promise.resolve(view(job)).then(job.onEnd).catch((err) => logger.warn(`Cleaning up after ${job.id} failed: ${err?.message ?? err}`));
  }

  /**
   * An export part ended cleanly well before the end asked for: keeps it as a piece and starts the
   * next part from where it got to. Resolves false when the export should finish instead.
   */
  async function continueIfShort(job, code) {
    if (!job.continueFrom || job.stopAsked || code !== 0 || !(await fileSize(partPath(job.id)))) return false;
    const plan = nextPart({
      maxSecs: job.maxSecs, offsetSecs: job.offsetSecs, reachedSecs: job.watch?.reachedSecs(), parts: job.pieces.length, stalls: job.stalls,
    });
    if (!plan) return false;
    if (plan.cutSecs > 0) {
      const name = pieceName(job.id, job.pieces.length + 1);
      await fs.rename(partPath(job.id), path.join(dir, name));
      job.pieces.push({ name, cutSecs: plan.cutSecs });
    } else {
      await fs.rm(partPath(job.id), { force: true });
    }
    Object.assign(job, { offsetSecs: plan.nextOffset, stalls: plan.stalls, lastReached: 0 });
    let next = null;
    try {
      next = await job.continueFrom(plan.nextOffset);
    } catch (err) {
      logger.warn(`Saving ${job.id}: the next part could not be opened: ${redactUrls(err?.message ?? String(err))}`);
    }
    if (!next || job.stopAsked) return false;
    logger.info?.(`Saving ${job.id}: the recording stopped at ${plan.nextOffset} s of ${job.maxSecs} s; going on from there (part ${job.pieces.length + 1}).`);
    job.state = 'recording';
    job.lastReached = null;
    spawnPart(job, next.inputArgs, job.maxSecs - plan.nextOffset);
    return true;
  }

  /** One ffmpeg run (an export may need several) has ended. */
  async function partEnded(job, code, tail) {
    clearTimer(job.wallTimer);
    clearTimer(job.killTimer);
    job.watch?.close();
    try {
      if (await continueIfShort(job, code)) return;
    } catch (err) {
      logger.warn(`Saving ${job.id}: going on failed: ${err.message}`);
    }
    await finish(job, code, tail);
    job.resolveDone();
  }

  const names = async () => { try { return await fs.readdir(dir); } catch { return []; } };
  const keptCount = async () => (await names()).filter(isFileId).length;

  /** Bytes used by saved and half-written videos. */
  async function usedBytes() {
    const ours = (await names()).filter((n) => isFileId(n) || isPartName(n) || isPieceName(n));
    const sizes = await Promise.all(ours.map((n) => fileSize(path.join(dir, n))));
    return sizes.reduce((sum, n) => sum + n, 0);
  }

  /** Free bytes on the clips disk; Infinity when the system cannot say. */
  async function freeBytes() {
    try { const s = await statfsFn(dir); return Number(s.bavail) * Number(s.bsize); } catch { return Infinity; }
  }

  /** Removes "<id>.mp4.part" files and export parts an earlier run left behind (it stopped mid-recording). */
  async function removeLeftovers() {
    const parts = (await names()).filter((n) => isPartName(n) || isPieceName(n));
    await Promise.all(parts.map((n) => fs.rm(path.join(dir, n), { force: true }).catch(() => undefined)));
    if (parts.length) logger.warn(`Removed ${parts.length} unfinished video file(s) left from an earlier run.`);
  }
  const leftoversGone = removeLeftovers();

  /** Throws LIMIT when another video would pass the files, bytes or free-disk limits. */
  async function checkRoom() {
    await leftoversGone;
    if ((await keptCount()) + jobs.size + reserved > maxKept) throw new ClipError('LIMIT', `There are already ${maxKept} saved videos. Delete some first.`);
    const used = await usedBytes();
    if (used >= maxBytes) {
      throw new ClipError('LIMIT', `Saved videos already use ${gbText(used)} (the limit is ${gbText(maxBytes)}). Delete some first.`);
    }
    await fs.mkdir(dir, { recursive: true });
    if ((await freeBytes()) < minFreeBytes) {
      throw new ClipError('LIMIT', `The server's disk is almost full (less than ${gbText(minFreeBytes)} free). Delete saved videos or free up space first.`);
    }
  }

  /**
   * Starts one ffmpeg run. Its place among the jobs at once is held from the first moment (before
   * any await) and given back if it is refused later.
   * @param {{ kind: 'live'|'rec', nvrId: string, source: number|string, stamp: string, inputArgs: string[],
   *   maxSecs: number, wallLimitMs: number, meta?: object, onEnd?: (clip: object) => unknown, watchEnd?: boolean,
   *   continueFrom?: (offsetSecs: number) => Promise<{ inputArgs: string[] }|null>, leadSecs?: number }} spec
   *   leadSecs: how much earlier than asked the source may start (a CP Plus save starts on the
   *   keyframe before the moment): the file may be that much longer, so its end is not cut
   *   onEnd: called once ffmpeg has ended and the file is kept or thrown away (e.g. closes a play stream)
   *   continueFrom (with watchEnd): opens the recording again from offsetSecs after its start, when
   *   a part stopped well before the end (export-parts.js); null when it cannot
   *   watchEnd: the source is a recording with an end; the file is finished once it is over, even
   *   if go2rtc opens the source again (see export-watch.js)
   */
  function start(spec) {
    if (jobs.size + reserved >= maxActive) {
      return Promise.reject(new ClipError('BUSY', `At most ${maxActive} videos can be saved at once. Wait for one to finish.`));
    }
    reserved += 1;
    let held = true;
    const release = () => { if (held) { held = false; reserved -= 1; } };
    return launch(spec, release).finally(release);
  }

  async function launch({
    kind, nvrId, source, stamp, inputArgs, maxSecs, wallLimitMs, meta = {}, onEnd, watchEnd = false, continueFrom = null, leadSecs = 0,
  }, release) {
    const ffmpeg = await available();
    if (!ffmpeg.available) throw new ClipError('UNAVAILABLE', ffmpeg.reason);
    await checkRoom();
    const id = makeClipId(kind, nvrId, source, stamp);
    const job = {
      id, kind, nvrId, source: Number(source), state: 'recording', startedAt: now(), maxSecs, meta: Object.freeze({ ...meta }), onEnd,
      watchEnd, wallLimitMs, continueFrom: watchEnd ? continueFrom : null, pieces: [], offsetSecs: 0, stalls: 0, stopAsked: false,
      leadSecs: Number.isFinite(leadSecs) && leadSecs > 0 ? leadSecs : 0,
    };
    job.done = new Promise((resolve) => { job.resolveDone = resolve; });
    release(); // the held place becomes this job, in the same step
    jobs.set(id, job);
    spawnPart(job, inputArgs, maxSecs);
    return view(job);
  }

  /** Starts one ffmpeg run of a job, writing "<id>.mp4.part": `secs` of the source at most. */
  function spawnPart(job, inputArgs, secs) {
    const progress = job.watchEnd ? PROGRESS_ARGS : [];
    const args = ['-hide_banner', '-loglevel', 'error', ...progress, ...inputArgs, ...mp4OutputArgs(secs + job.leadSecs, partPath(job.id))];
    const child = spawnFn(ffmpegBin, args, { stdio: ['pipe', job.watchEnd ? 'pipe' : 'ignore', 'pipe'], windowsHide: true });
    job.child = child;
    if (job.watchEnd) watchForEnd(job, secs);
    let tail = '';
    // Each piece is redacted before it is added, so cutting the tail never splits a login out of reach.
    child.stderr?.on('data', (d) => { tail = (tail + redactUrls(String(d))).slice(-ERROR_TAIL_CHARS); });
    child.stdin?.on('error', () => undefined); // ffmpeg may already be gone when "q" is sent
    let settled = false;
    const end = (code) => { if (settled) return; settled = true; partEnded(job, code, tail).catch(job.resolveDone); };
    child.on('error', (err) => { tail += ` ${redactUrls(err.message)}`; end(null); });
    child.on('exit', (code) => end(code));
    // ffmpeg stops itself at its length; this catches a source that never sends anything.
    job.wallTimer = setTimer(() => { stop(job.id).catch(() => undefined); }, job.wallLimitMs);
  }

  /** Asks a recording ffmpeg to finish the file ("q"); stops it hard if it has not after `grace` ms. */
  function askToFinish(job, grace) {
    if (job.state !== 'recording') return;
    job.state = 'stopping';
    try { job.child.stdin?.write('q'); } catch { /* already gone */ }
    job.killTimer = setTimer(() => job.child.kill?.('SIGKILL'), grace);
  }

  /** Reads an export's -progress reports and finishes the file once the recording is over. */
  function watchForEnd(job, secs) {
    job.watch = createExportWatch({
      maxSecs: secs, setTimer, clearTimer,
      onOver: (reason) => {
        const why = reason === 'restarted' ? 'the source started over' : 'the source ended';
        logger.info?.(`Saving ${job.id}: the recording is over (${why}); finishing the file.`);
        askToFinish(job, endGraceMs);
      },
    });
    job.child.stdout?.on('data', (d) => job.watch.feed(d));
  }

  /** Asks ffmpeg to finish ("q"), then stops it hard if it does not. Resolves when it has ended. */
  async function stop(id) {
    const job = jobs.get(id);
    if (!job) return status(id);
    job.stopAsked = true; // a stopped export is not carried on in another part
    askToFinish(job, graceMs);
    await job.done;
    return view(job);
  }

  /** @param {string} id @returns {Promise<object|null>} */
  async function status(id) {
    if (!parseClipId(id)) return null;
    const job = jobs.get(id);
    if (job) return view(job);
    if (failures.has(id)) return failures.get(id);
    const stat = await statOf(finalPath(id));
    if (!stat?.size) return null;
    if (finished.has(id)) return finished.get(id);
    const p = parseClipId(id);
    return Object.freeze({
      id, kind: p.kind, nvrId: p.nvrId, source: p.source, state: 'done', startedAt: null, endedAt: Math.round(stat.mtimeMs),
      maxSecs: null, size: stat.size, error: '', meta: {},
    });
  }

  /** Saved videos (newest first), then the ones being saved and recent failures. */
  async function list() {
    await leftoversGone;
    const files = (await names()).filter(isFileId);
    const saved = (await Promise.all(files.map((n) => status(n.slice(0, -4))))).filter(Boolean);
    const sorted = [...saved].sort((a, b) => b.endedAt - a.endedAt);
    return [...[...jobs.values()].map(view), ...sorted, ...failures.values()];
  }

  /** Where a finished video is on disk, or null. @param {string} id */
  async function file(id) {
    if (!parseClipId(id) || jobs.has(id)) return null;
    const size = await fileSize(finalPath(id));
    return size ? Object.freeze({ path: finalPath(id), size }) : null;
  }

  /** Deletes a saved video. @returns {Promise<boolean>} false when there was none */
  async function remove(id) {
    if (!parseClipId(id)) return false;
    if (jobs.has(id)) throw new ClipError('BUSY', 'This video is still being saved. Stop it first.');
    failures.delete(id);
    finished.delete(id);
    const there = (await fileSize(finalPath(id))) > 0;
    await fs.rm(finalPath(id), { force: true });
    return there;
  }

  /**
   * Finishes every running job (app shutdown). With `limitMs`, resolves after at most that long
   * even if a job has not ended yet.
   * @param {{ limitMs?: number }} [opts]
   */
  function stopAll({ limitMs } = {}) {
    const all = Promise.all([...jobs.keys()].map((id) => stop(id).catch(() => undefined))).then(() => undefined);
    if (!limitMs) return all;
    let timer;
    const late = new Promise((resolve) => { timer = setTimer(resolve, limitMs); timer?.unref?.(); });
    return Promise.race([all, late]).finally(() => clearTimer(timer));
  }

  /** The jobs running now. */
  const running = () => [...jobs.values()].map(view);

  return Object.freeze({ available, start, stop, status, list, file, remove, stopAll, running });
}
