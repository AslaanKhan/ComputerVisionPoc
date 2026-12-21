// Makes a preview picture small (320 px wide, about 15 KB) with ffmpeg. Without ffmpeg, or when
// it fails, the picture is kept as the recorder sent it (a sub stream's is already small).
import { spawn as defaultSpawn } from 'node:child_process';

export const PREVIEW_WIDTH = 320;
/** Pictures up to this wide are kept as they are. */
const KEEP_UP_TO_WIDTH = 400;
const SHRINK_TIMEOUT_MS = 10_000;
const MAX_OUT_BYTES = 2 * 1024 * 1024;
/** JPEG quality for ffmpeg's mjpeg encoder: 2 (best) to 31; 7 gives about 15 KB at 320 px. */
const QUALITY = 7;
const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2]);

/** A JPEG's width from its frame header, or null. @param {Buffer} jpeg @returns {number|null} */
export function jpegWidth(jpeg) {
  if (!Buffer.isBuffer(jpeg) || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < jpeg.length) {
    if (jpeg[i] !== 0xff) return null;
    const marker = jpeg[i + 1];
    if (SOF_MARKERS.has(marker)) return jpeg.readUInt16BE(i + 7);
    i += 2 + jpeg.readUInt16BE(i + 2);
  }
  return null;
}

const isJpeg = (buf) => buf.length > 2 && buf[0] === 0xff && buf[1] === 0xd8;

/**
 * @param {{ ffmpegBin: string, spawn?: typeof defaultSpawn, timeoutMs?: number }} opts
 * @returns {(jpeg: Buffer) => Promise<Buffer>}
 */
export function createShrinker({ ffmpegBin, spawn = defaultSpawn, timeoutMs = SHRINK_TIMEOUT_MS }) {
  let missing = false;

  const run = (jpeg) => new Promise((resolve) => {
    let child;
    try {
      child = spawn(ffmpegBin, [
        '-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0',
        '-vf', `scale=${PREVIEW_WIDTH}:-2`, '-frames:v', '1', '-q:v', String(QUALITY), '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1',
      ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      missing = true;
      resolve(jpeg);
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => { child.kill(); done(jpeg); }, timeoutMs);
    child.on('error', () => { missing = true; done(jpeg); });
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_OUT_BYTES) { child.kill(); done(jpeg); return; }
      chunks.push(chunk);
    });
    child.on('close', (code) => {
      const out = Buffer.concat(chunks);
      done(code === 0 && isJpeg(out) ? out : jpeg);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(jpeg);
  });

  return async (jpeg) => {
    const width = jpegWidth(jpeg);
    if (missing || (width !== null && width <= KEEP_UP_TO_WIDTH)) return jpeg;
    return run(jpeg);
  };
}
