// Turns one video keyframe (Annex-B H.265/H.264 with its parameter sets, as CP Plus sends
// every keyframe) into a JPEG with ffmpeg. Used for still pictures of CP Plus cameras.
import { spawn as defaultSpawn } from 'node:child_process';
import { IsapiError } from '../isapi/client.js';

const CONVERT_TIMEOUT_MS = 10_000;
const MAX_JPEG_BYTES = 10 * 1024 * 1024;
const INPUT_FORMATS = Object.freeze({ hevc: 'hevc', h264: 'h264' });

/**
 * @param {{ data: Buffer, codec?: string }} keyframe
 * @param {{ ffmpegBin: string, signal?: AbortSignal, spawn?: typeof defaultSpawn, timeoutMs?: number }} opts
 * @returns {Promise<Buffer>} JPEG bytes
 */
export function keyframeToJpeg(keyframe, { ffmpegBin, signal, spawn = defaultSpawn, timeoutMs = CONVERT_TIMEOUT_MS }) {
  const format = INPUT_FORMATS[keyframe.codec ?? 'hevc'];
  if (!format) return Promise.reject(new IsapiError('BAD_RESPONSE', "This camera's picture format isn't supported for still pictures."));
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegBin, [
      '-hide_banner', '-loglevel', 'error', '-f', format, '-i', 'pipe:0',
      '-frames:v', '1', '-q:v', '4', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const chunks = [];
    let size = 0;
    let settled = false;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) { child.kill(); reject(err); } else resolve(value);
    };
    const onAbort = () => done(new IsapiError('CANCELLED'));
    const timer = setTimeout(() => done(new IsapiError('TIMEOUT', "The camera's picture took too long to prepare.")), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (err) => done(new IsapiError('NOT_FOUND',
      `Still pictures need ffmpeg, which could not run here (${err.code ?? err.message}).`)));
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_JPEG_BYTES) { done(new IsapiError('BAD_RESPONSE')); return; }
      chunks.push(chunk);
    });
    child.on('close', (code) => {
      const jpeg = Buffer.concat(chunks);
      if (code === 0 && jpeg.length > 2 && jpeg[0] === 0xff && jpeg[1] === 0xd8) done(null, jpeg);
      else done(new IsapiError('BAD_RESPONSE', "The camera's picture could not be read."));
    });
    child.stdin.on('error', () => {}); // ffmpeg may exit before reading everything
    child.stdin.end(keyframe.data);
  });
}
