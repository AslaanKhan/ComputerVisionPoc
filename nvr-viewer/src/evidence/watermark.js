// The visible watermark of an evidence pack: a few lines of text (camera, recorder, times, who
// exported it and when) drawn on the picture by ffmpeg. That needs a re-encode, so it is off
// unless asked for, runs at the lowest CPU priority on one thread, and one pack at a time
// (packs.js). Measured on a 60 s 1080p clip: 48 s of one core, about 1.4x real time.
//
// ffmpeg reads the text and the font from files in the pack's working folder, by relative
// names ("wm.txt", "font.ttf"), so nothing typed by a person is ever part of the filter text.
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';

export const TEXT_FILE = 'wm.txt';
export const FONT_FILE = 'font.ttf';
export const OUTPUT_FILE = 'watermarked.mp4';
const MAX_LINE_CHARS = 120;
const ERROR_TAIL_CHARS = 600;
/** A watermark may take this long per second of video before it is stopped (slow server). */
const MS_PER_VIDEO_SEC = 4000;
const MIN_WALL_MS = 5 * 60_000;

/** Fonts tried in order when NVR_APP_WATERMARK_FONT is not set (Debian's ffmpeg brings DejaVu). */
export const FONT_CANDIDATES = Object.freeze([
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/TTF/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
  'C:/Windows/Fonts/arial.ttf',
  '/System/Library/Fonts/Supplemental/Arial.ttf',
]);

/**
 * The font file to draw with: the one set, else the first that exists; null when none.
 * @param {string} [configured] @param {(p: string) => boolean} [exists]
 */
export function findFont(configured = '', exists = existsSync) {
  const wanted = String(configured ?? '').trim();
  if (wanted) return exists(wanted) ? wanted : null;
  return FONT_CANDIDATES.find((p) => exists(p)) ?? null;
}

/** Text safe to draw: one line, no control characters, cut to length. @param {unknown} text */
const clean = (text) => String(text ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_LINE_CHARS);
const clockText = (t) => (t ? String(t).replace('T', ' ') : 'not known');

/**
 * @param {{ cameraNo: number, cameraName?: string, recorderName: string, start: string|null, end: string|null,
 *   exportedBy?: string, exportedAtUtc: string }} facts  times "YYYY-MM-DDTHH:MM:SS" (recorder clock)
 * @returns {string[]}
 */
export function watermarkLines(facts) {
  const camera = `Camera ${facts.cameraNo}${facts.cameraName ? ` - ${facts.cameraName}` : ''}`;
  const by = facts.exportedBy ? `Exported by ${facts.exportedBy}` : 'Exported';
  return [
    clean(`${camera} | Recorder: ${facts.recorderName}`),
    clean(`Recorded ${clockText(facts.start)} to ${clockText(facts.end)} (recorder clock)`),
    clean(`${by} at ${String(facts.exportedAtUtc).replace('T', ' ').replace(/\.\d+Z$/, ' UTC')}`),
  ];
}

/** The filter: white text on a dark box, bottom left, sized to the picture. Fixed text only. */
export const WATERMARK_FILTER = `drawtext=fontfile=${FONT_FILE}:textfile=${TEXT_FILE}:expansion=none:fontsize=h/40`
  + ':fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=10:line_spacing=6:x=16:y=h-th-16';

/**
 * ffmpeg arguments: the picture re-encoded with the text on it, the sound copied.
 * @param {string} input  the original MP4 (absolute path) @returns {string[]}
 */
export function watermarkArgs(input) {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', input,
    '-map', '0:v:0', '-map', '0:a:0?', '-vf', WATERMARK_FILTER, '-filter_threads', '1',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p', '-threads', '1',
    '-c:a', 'copy', '-movflags', '+faststart', '-f', 'mp4', '-y', OUTPUT_FILE,
  ];
}

/** How long one watermark run may take. @param {number|null} secs  length of the video */
export const watermarkWallMs = (secs) => Math.max(MIN_WALL_MS, Math.ceil(Number(secs) || 0) * MS_PER_VIDEO_SEC);

/** Lowest CPU priority for a child; a system that refuses keeps it at normal. */
function lowerPriority(pid, setPriority) {
  if (!pid) return;
  try { setPriority(pid, os.constants.priority.PRIORITY_LOW); } catch { /* not allowed here */ }
}

/**
 * Runs ffmpeg in `cwd` (which holds wm.txt and font.ttf) and resolves when watermarked.mp4 is written.
 * @param {{ ffmpegBin: string, input: string, cwd: string, wallMs: number, spawnFn?: typeof nodeSpawn,
 *   setPriority?: typeof os.setPriority, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} opts
 * @returns {Promise<void>}  rejects with a plain message
 */
export function runWatermark({
  ffmpegBin, input, cwd, wallMs, spawnFn = nodeSpawn, setPriority = os.setPriority, setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnFn(ffmpegBin, watermarkArgs(input), { cwd, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    } catch (err) {
      reject(new Error(`ffmpeg could not start: ${err.message}`));
      return;
    }
    lowerPriority(child.pid, setPriority);
    let tail = '';
    let timedOut = false;
    child.stderr?.on('data', (d) => { tail = (tail + String(d)).slice(-ERROR_TAIL_CHARS); });
    const timer = setTimer(() => { timedOut = true; child.kill?.('SIGKILL'); }, wallMs);
    let settled = false;
    const end = (code, err) => {
      if (settled) return;
      settled = true;
      clearTimer(timer);
      if (code === 0 && !timedOut) { resolve(); return; }
      const why = timedOut ? 'it took too long' : (err?.message || tail.trim() || `ffmpeg ended with code ${code}`);
      reject(new Error(`The watermark could not be added (${why}).`));
    };
    child.on('error', (err) => end(null, err));
    child.on('exit', (code) => end(code));
  });
}
