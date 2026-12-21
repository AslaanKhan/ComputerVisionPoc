// Where recorded video lives and how long it is kept. One folder per camera
// (<findings>/video/<nvrId>-<cameraNo>/), one file per ~10 minutes named by its local start time
// (20261221-143005.mp4). Names are made here and checked strictly when asked for over HTTP, so a
// request can never reach another file. Oldest files go first when video is older than the hours
// kept or takes more than the gigabytes allowed; below the free-space floor recording pauses.
import { readdir, rm, stat, statfs } from 'node:fs/promises';
import path from 'node:path';

export const GB = 1024 ** 3;
export const HOUR_MS = 60 * 60 * 1000;
export const DEFAULT_HOURS = 48;
export const DEFAULT_GB = 60;
export const MIN_FREE_GB = 10;
export const RESUME_FREE_GB = 11; // a little above the floor, so recording does not flap on and off
export const CAMERA_DIR = /^[a-f0-9]{8}-\d{1,3}$/;
export const SEGMENT_NAME = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-(\d))?\.mp4$/;

const pad = (n, w = 2) => String(n).padStart(w, '0');

/** "20261221-143005.mp4" for a time, in this computer's local time; `n` > 0 adds "-n" for a second file in the same second. */
export function segmentName(ms, n = 0) {
  const d = new Date(ms);
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${stamp}${n > 0 ? `-${n}` : ''}.mp4`;
}

export const isSegmentName = (name) => typeof name === 'string' && SEGMENT_NAME.test(name);
export const isCameraDir = (name) => typeof name === 'string' && CAMERA_DIR.test(name);

/** The local start time a segment name stands for, or null when it is not one. */
export function segmentTime(name) {
  const m = isSegmentName(name) ? SEGMENT_NAME.exec(name) : null;
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  const date = new Date(y, mo - 1, d, h, mi, s);
  return date.getMonth() === mo - 1 && date.getDate() === d ? date.getTime() : null;
}

/** "69ad3db5-16" for camera key "69ad3db5:16". */
export const cameraDir = (key) => key.replace(':', '-');
export const cameraKeyOfDir = (dir) => dir.replace('-', ':');

/** Hours and gigabytes kept, from LAB_VIDEO_HOURS (1..720) and LAB_VIDEO_GB (1..10000). */
export function videoLimits(env = process.env) {
  const pick = (raw, min, max, fallback) => {
    const n = Number(raw);
    return raw !== undefined && raw !== '' && Number.isFinite(n) && n >= min && n <= max ? n : fallback;
  };
  const hours = pick(env.LAB_VIDEO_HOURS, 1, 720, DEFAULT_HOURS);
  const gb = pick(env.LAB_VIDEO_GB, 1, 10000, DEFAULT_GB);
  return Object.freeze({ hours, gb, maxAgeMs: hours * HOUR_MS, maxBytes: gb * GB, minFreeBytes: MIN_FREE_GB * GB, resumeFreeBytes: RESUME_FREE_GB * GB });
}

/**
 * Which files to delete, oldest first: those that ended before `now - maxAgeMs`, then more of
 * the oldest until the rest fit in `maxBytes`. Files in `busy` (being written) and `kept` (the
 * user or a test kept them) are never chosen, but their bytes still count towards `maxBytes`.
 * @param {{ file: string, endedAt: number, startedAt: number, bytes: number }[]} files
 * @returns {string[]} the `file` of each one to delete
 */
export function pickForDeletion(files, { now, maxAgeMs, maxBytes, busy = new Set(), kept = new Set() }) {
  const done = files.filter((f) => !busy.has(f.file) && !kept.has(f.file)).sort((a, b) => a.startedAt - b.startedAt || a.file.localeCompare(b.file));
  let total = files.reduce((sum, f) => sum + f.bytes, 0);
  const out = [];
  for (const f of done) {
    const tooOld = f.endedAt < now - maxAgeMs;
    if (!tooOld && total <= maxBytes) continue;
    out.push(f.file);
    total -= f.bytes;
  }
  return out;
}

/**
 * Whether recording may go on with this much free disk: stops below the floor, starts again only
 * a little above it.
 */
export function diskAllows(freeBytes, wasAllowed, { minFreeBytes, resumeFreeBytes }) {
  if (freeBytes === null) return wasAllowed;
  return wasAllowed ? freeBytes >= minFreeBytes : freeBytes >= resumeFreeBytes;
}

/** Free bytes on the disk holding `dir`, or null when it cannot be told. */
export async function freeBytes(dir) {
  try {
    const s = await statfs(dir);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

/** Every video file on disk: { file: "dir/name", camera, bytes, startedAt, endedAt (its last change) }. */
export async function listVideoFiles(videoDir) {
  const dirs = (await readdir(videoDir).catch(() => [])).filter(isCameraDir);
  const lists = await Promise.all(dirs.map(async (dir) => {
    const names = (await readdir(path.join(videoDir, dir)).catch(() => [])).filter(isSegmentName);
    return Promise.all(names.map(async (name) => {
      const info = await stat(path.join(videoDir, dir, name)).catch(() => null);
      return info && { file: `${dir}/${name}`, camera: cameraKeyOfDir(dir), bytes: info.size, startedAt: segmentTime(name), endedAt: info.mtimeMs };
    }));
  }));
  return lists.flat().filter(Boolean);
}

/** The full path of "dir/name" under `videoDir`, or null when the name is not one this lab makes. */
export function videoPath(videoDir, rel) {
  const [dir, name, ...rest] = String(rel).split('/');
  if (rest.length || !isCameraDir(dir) || !isSegmentName(name)) return null;
  return path.join(videoDir, dir, name);
}

/** Deletes the files ("dir/name"); missing ones are skipped. */
export async function removeVideoFiles(videoDir, files) {
  await Promise.all(files.map((f) => videoPath(videoDir, f)).filter(Boolean).map((p) => rm(p, { force: true })));
}
