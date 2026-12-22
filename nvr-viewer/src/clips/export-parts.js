// Recordings saved in parts. A recorder's playback may stop well before the end asked for (a
// Hikvision behind the ISUP gateway stops after about 95 s and go2rtc then plays the range again
// from its start). Rather than keep that first part as if it were the whole, the export goes on
// from the time already reached, with a new playback from there, and the parts are joined into
// one MP4 at the end (stream copy, each part cut at the whole second the next one starts from).
// A limit on parts, and on parts that bring nothing new, keeps a recorder that never gets further
// from being asked for ever; such an export is kept as "partial" and says how much it holds.
import { spawn as nodeSpawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { END_SLACK_SECS } from './export-watch.js';

/** At most this many parts in one export (30 minutes in ~95 s parts is about 19). */
export const MAX_PARTS = 30;
/** A part that brings less than this is a stall. */
export const MIN_PROGRESS_SECS = 3;
/** This many stalls in a row: the recorder has nothing more to give. */
export const MAX_STALLS = 2;
const JOIN_TIMEOUT_MS = 5 * 60_000;
const ERROR_TAIL_CHARS = 600;

/** How close to the length asked for counts as all of it. @param {number} maxSecs */
export const completeSlack = (maxSecs) => Math.min(END_SLACK_SECS, maxSecs / 2);

/**
 * After a part ended cleanly: whether to go on, and from where.
 * @param {{ maxSecs: number, offsetSecs: number, reachedSecs: number|null, parts: number, stalls: number }} s
 *   offsetSecs: where this part started (seconds from the export's start); reachedSecs: media time it holds
 * @returns {{ cutSecs: number, nextOffset: number, stalls: number }|null}  null: stop here
 *   cutSecs: how much of this part to keep (it ends where the next part starts)
 */
export function nextPart({ maxSecs, offsetSecs, reachedSecs, parts, stalls }) {
  const reached = Math.max(0, Number(reachedSecs) || 0);
  const total = offsetSecs + reached;
  if (total >= maxSecs - completeSlack(maxSecs)) return null;
  if (parts + 1 >= MAX_PARTS) return null;
  const nextOffset = Math.floor(total);
  const nextStalls = nextOffset - offsetSecs >= MIN_PROGRESS_SECS ? 0 : stalls + 1;
  if (nextStalls >= MAX_STALLS) return null;
  return Object.freeze({ cutSecs: nextOffset - offsetSecs, nextOffset, stalls: nextStalls });
}

/** Whether an export holding `secs` of `maxSecs` is short of what was asked. */
export const isPartial = (secs, maxSecs) => secs < maxSecs - completeSlack(maxSecs);

const PART_NAME_RE = /^[A-Za-z0-9_]+\.piece\d{1,2}\.mp4$/;

/**
 * The concat list ("ffconcat"): each part by its bare name (they sit beside the list), every
 * part but the last cut where the next one starts.
 * @param {{ name: string, cutSecs: number|null }[]} parts
 */
export function concatList(parts) {
  const lines = ['ffconcat version 1.0'];
  for (const p of parts) {
    if (!PART_NAME_RE.test(p.name)) throw new Error(`Not a part name: ${p.name}`);
    lines.push(`file '${p.name}'`);
    if (p.cutSecs !== null && p.cutSecs !== undefined) lines.push(`outpoint ${Number(p.cutSecs).toFixed(3)}`);
  }
  return `${lines.join('\n')}\n`;
}

/** ffmpeg arguments that join the parts listed in `listFile` into `output`, stream copy only. */
export function joinArgs(listFile, output) {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'concat', '-i', listFile,
    '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', '-y', output,
  ];
}

/**
 * Joins the parts into `output`. The parts and the list are left for the caller to remove.
 * @param {{ ffmpegBin: string, dir: string, id: string, parts: { name: string, cutSecs: number|null }[], output: string,
 *   spawnFn?: typeof nodeSpawn, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} opts
 * @returns {Promise<string>} the list file's path
 */
export async function joinParts({ ffmpegBin, dir, id, parts, output, spawnFn = nodeSpawn, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const listFile = path.join(dir, `${id}.parts.txt`);
  await fs.writeFile(listFile, concatList(parts), { mode: 0o600 });
  await new Promise((resolve, reject) => {
    const child = spawnFn(ffmpegBin, joinArgs(listFile, output), { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let tail = '';
    child.stderr?.on('data', (d) => { tail = (tail + String(d)).slice(-ERROR_TAIL_CHARS); });
    const timer = setTimer(() => child.kill?.('SIGKILL'), JOIN_TIMEOUT_MS);
    let settled = false;
    const end = (code, err) => {
      if (settled) return;
      settled = true;
      clearTimer(timer);
      if (code === 0) resolve();
      else reject(new Error(`joining the parts failed: ${err?.message || tail.trim() || `code ${code}`}`));
    };
    child.on('error', (err) => end(null, err));
    child.on('exit', (code) => end(code));
  });
  return listFile;
}
