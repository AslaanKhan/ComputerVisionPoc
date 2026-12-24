// A recorder's video repackaged for the browser: fragmented MP4 that a <video> can take while it is
// still arriving. The pictures are copied as they are, or converted to H.264 for a browser that cannot play
// the camera's H.265 (that costs the server work: smaller pictures, two threads); sound becomes AAC.
import { spawn as nodeSpawn } from 'node:child_process';
import { constants, setPriority as osSetPriority } from 'node:os';
import { Readable, pipeline } from 'node:stream';

/** Hikvision's 40-byte file header: how ffmpeg knows its sound is G.711 (see isup/sound-relay.js). */
const IMKH_HEADER = Buffer.concat([Buffer.from('IMKH', 'latin1'), Buffer.alloc(36)]);
const FRAGMENT_US = 500_000;
/** A gap in the recording stays a gap (ffmpeg would close one of over 10 s, and every time after it be wrong). */
const KEEP_GAPS_SECS = 1_000_000;
const TAIL_CHARS = 400;

const AS_IT_IS = ['-c:v', 'copy'];
const TO_H264 = [
  '-vf', "scale='min(1280,iw)':-2", '-fps_mode', 'passthrough', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '25', '-bf', '0',
  '-pix_fmt', 'yuv420p', '-threads', '2', '-force_key_frames', 'expr:gte(t,n_forced*2)',
];

/** @param {{ format: 'mpeg'|'dhav', hasSound: boolean, isConverted?: boolean }} opts @returns {string[]} */
export const remuxArgs = ({ format, hasSound, isConverted = false }) => [
  '-hide_banner', '-loglevel', 'error', '-dts_delta_threshold', String(KEEP_GAPS_SECS), '-f', format, '-probesize', '2000000', '-analyzeduration', '1500000', '-i', 'pipe:0',
  '-map', '0:v:0', ...(hasSound ? ['-map', '0:a:0?'] : []), ...(isConverted ? TO_H264 : AS_IT_IS), ...(hasSound ? ['-c:a', 'aac', '-ac', '1', '-b:a', '64k'] : []),
  '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-frag_duration', String(FRAGMENT_US), '-f', 'mp4', 'pipe:1',
];

/** Converting takes whatever the processor has: live video and everyone else go first. */
function stepBack(pid, setPriority) {
  try { setPriority(pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* already over, or not allowed here: it converts all the same */ }
}

/**
 * @param {{ ffmpegBin: string, format: 'mpeg'|'dhav', hasSound: boolean, isConverted?: boolean, chunks: AsyncIterable<Buffer>, spawnFn?: typeof nodeSpawn,
 *   setPriority?: typeof osSetPriority }} opts
 * @returns {{ output: import('node:stream').Readable, done: Promise<string>, stop: () => void }}
 *   done: resolves when it is over, with what went wrong ('' when nothing did)
 */
export function remux({ ffmpegBin, format, hasSound, isConverted = false, chunks, spawnFn = nodeSpawn, setPriority = osSetPriority }) {
  const child = spawnFn(ffmpegBin, remuxArgs({ format, hasSound, isConverted }), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  if (isConverted && child.pid) stepBack(child.pid, setPriority);
  let tail = '';
  let isStopped = false;
  child.stderr.on('data', (d) => { tail = (tail + String(d)).slice(-TAIL_CHARS); });
  async function* input() {
    if (format === 'mpeg' && hasSound) yield IMKH_HEADER;
    yield* chunks;
  }
  // The reader's own clean-up runs however this ends: the pipeline closes the generator.
  pipeline(Readable.from(input(), { objectMode: false, highWaterMark: 256 * 1024 }), child.stdin, () => undefined);
  const done = new Promise((resolve) => {
    child.on('error', (err) => { child.stdin.destroy(); resolve(err.message); });
    child.on('close', (code) => resolve(isStopped || code === 0 ? '' : tail.trim() || `code ${code}`));
  });
  return { output: child.stdout, done, stop() { isStopped = true; child.kill('SIGKILL'); } };
}
