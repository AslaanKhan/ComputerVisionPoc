// The watch station: records the chosen cameras and keeps the lab running on them in a browser of
// its own, while nobody is at the screen. What it should do is saved in watch.json and picked up
// again when the lab server starts. Every few minutes it deletes the oldest video beyond the hours
// and gigabytes kept, and pauses recording while the disk is nearly full.
import { existsSync, mkdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { createRecorder, fileTimes } from './recorder.js';
import { repairSegment } from './segment-file.js';
import { createWatchBrowser, watchUrl } from './watch-browser.js';
import { emptyWatch, keyOf, loadWatch, saveWatch } from './watch-state.js';
import {
  diskAllows, freeBytes, GB, listVideoFiles, pickForDeletion, removeVideoFiles, videoLimits, videoPath,
} from './video-files.js';

export const HOUSEKEEPING_MS = 5 * 60 * 1000;
export const LAB_ALIVE_MS = 30_000;

/**
 * @param {{ dir: string, recordings: object, appBase: string, port: number, log?: (line: string) => void,
 *   recorder?: object, browser?: object, now?: () => number, env?: NodeJS.ProcessEnv }} deps
 */
export function createWatchStation({ dir, recordings, appBase, port, log = () => {}, now = Date.now, env = process.env, ...deps }) {
  const videoDir = path.join(dir, 'video');
  const stateFile = path.join(dir, 'watch.json');
  mkdirSync(videoDir, { recursive: true });
  const limits = videoLimits(env);
  const recorder = deps.recorder ?? createRecorder({ videoDir, recordings, appBase, log, now });
  const browser = deps.browser ?? createWatchBrowser({ profileDir: path.join(dir, 'watch-browser'), log, env });
  const heartbeats = new Map();
  let watch = emptyWatch();
  let disk = { freeBytes: null, videoBytes: 0, files: 0, keptBytes: 0, keptFiles: 0, oldest: null, checkedAt: null, allowed: true };
  let timer = null;
  let busy = Promise.resolve();

  /** Runs changes one after another, so two quick clicks cannot interleave. */
  const serial = (fn) => {
    const run = busy.then(fn, fn);
    busy = run.catch(() => {});
    return run;
  };

  async function apply(next) {
    const keep = new Set(next.record ? next.cameras.map(keyOf) : []);
    for (const key of recorder.recording()) {
      if (!keep.has(key)) await recorder.stopRecording(parseKey(key));
    }
    // A camera already recording its chosen stream carries on; a changed stream restarts it.
    if (next.record) for (const c of next.cameras) await recorder.startRecording(c, { stream: c.stream });
    if (next.lab && next.cameras.length) await browser.open(watchUrl(port, next.cameras.map(keyOf), next.cameras.map((c) => c.stream)));
    else await browser.close();
    for (const key of heartbeats.keys()) if (!next.cameras.some((c) => keyOf(c) === key)) heartbeats.delete(key);
    watch = next;
  }

  const parseKey = (key) => ({ nvrId: key.split(':')[0], cameraNo: Number(key.split(':')[1]) });

  /** Finishes files a crash left open, and forgets rows whose file is gone. */
  async function repairUnfinished() {
    for (const row of recordings.unfinished()) {
      const file = videoPath(videoDir, row.file);
      const info = file && existsSync(file) ? await stat(file) : null;
      if (!info) { recordings.remove(row.file); continue; }
      const fixed = await repairSegment(file).catch((err) => { log(`watch: could not repair ${row.file}: ${err.message}`); return null; });
      const times = fileTimes({ firstAt: row.startedAt, lastAt: info.mtimeMs, durationMs: fixed?.durationMs ?? 0 });
      recordings.finish(row.id, { ...times, bytes: fixed?.bytes ?? info.size });
    }
  }

  /** Deletes video beyond the limits and pauses or resumes recording for the free disk space. */
  async function housekeeping() {
    const files = await listVideoFiles(videoDir);
    const kept = recordings.keptFiles();
    const doomed = pickForDeletion(files, { now: now(), maxAgeMs: limits.maxAgeMs, maxBytes: limits.maxBytes, busy: recorder.busyFiles(), kept });
    if (doomed.length) {
      await removeVideoFiles(videoDir, doomed);
      for (const f of doomed) recordings.remove(f);
      log(`watch: deleted ${doomed.length} old video file(s)`);
    }
    const onDisk = new Set(files.map((f) => f.file));
    for (const f of recordings.files()) if (!onDisk.has(f) && !recorder.busyFiles().has(f)) recordings.remove(f);
    const left = files.filter((f) => !doomed.includes(f.file));
    const keptLeft = left.filter((f) => kept.has(f.file));
    const free = await freeBytes(videoDir);
    const allowed = diskAllows(free, disk.allowed, limits);
    disk = {
      freeBytes: free, videoBytes: left.reduce((n, f) => n + f.bytes, 0), files: left.length,
      keptBytes: keptLeft.reduce((n, f) => n + f.bytes, 0), keptFiles: keptLeft.length,
      oldest: left.length ? Math.min(...left.map((f) => f.startedAt ?? f.endedAt)) : null, checkedAt: now(), allowed,
    };
    if (!allowed && !recorder.paused) await recorder.pauseAll(`The disk has less than ${Math.round(limits.minFreeBytes / GB)} GB free, so recording is paused`);
    if (allowed && recorder.paused) recorder.resumeAll();
  }

  const housekeep = () => serial(housekeeping).catch((err) => log(`watch: housekeeping failed: ${err.message}`));

  function labStatus(key) {
    const beat = heartbeats.get(key);
    if (!beat) return null;
    return { ...beat, alive: now() - beat.at < LAB_ALIVE_MS };
  }

  function status() {
    const rec = new Map(recorder.status().map((s) => [s.camera, s]));
    return {
      watching: { record: watch.record, lab: watch.lab, stream: watch.stream },
      cameras: watch.cameras.map((c) => ({ camera: keyOf(c), nvrId: c.nvrId, cameraNo: c.cameraNo, name: c.name, stream: c.stream, streams: c.streams, recording: rec.get(keyOf(c)) ?? null, lab: watch.lab ? labStatus(keyOf(c)) : null })),
      browser: browser.status(),
      disk: { ...disk, hours: limits.hours, gb: limits.gb, minFreeGb: Math.round(limits.minFreeBytes / GB), paused: recorder.paused },
    };
  }

  return Object.freeze({
    videoDir,
    /** Picks up what watch.json says, after finishing files a crash left open. */
    async resume() {
      await browser.cleanup?.().catch(() => {});
      await repairUnfinished().catch((err) => log(`watch: ${err.message}`));
      await housekeeping().catch((err) => log(`watch: housekeeping failed: ${err.message}`));
      const saved = await loadWatch(stateFile);
      if (saved.cameras.length) {
        log(`watch: carrying on with ${saved.cameras.length} camera(s) from watch.json`);
        await serial(() => apply(saved));
      }
      timer = setInterval(housekeep, HOUSEKEEPING_MS);
      timer.unref();
    },
    start: (next) => serial(async () => {
      await apply(next);
      await saveWatch(stateFile, watch);
      return status();
    }),
    stop: (keys) => serial(async () => {
      const cameras = keys === 'all' ? [] : watch.cameras.filter((c) => !keys.includes(keyOf(c)));
      await apply(cameras.length ? { ...watch, cameras } : emptyWatch());
      await saveWatch(stateFile, watch);
    }),
    heartbeat(beat) {
      if (!watch.cameras.some((c) => keyOf(c) === beat.camera)) return false;
      heartbeats.set(beat.camera, { state: beat.state, message: beat.message, stats: beat.stats, at: now() });
      return true;
    },
    housekeep,
    status,
    /** Stops recording (finishing the files) and closes the browser; watch.json is kept for next time. */
    async shutdown() {
      clearInterval(timer);
      await Promise.allSettled([recorder.stopAll(), browser.close()]);
    },
  });
}
