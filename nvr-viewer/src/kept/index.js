// Recordings played from the server's own short-lived copy (kept-store.js), for the recorders that
// send a recording faster than it plays: any speed, pause and skips are then the player's own doing.
import { spawn as nodeSpawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { createKeptStore } from './kept-store.js';
import { remux } from './remux.js';
import { IsapiError } from '../isapi/client.js';
import { logger as defaultLogger } from '../logger.js';

/** Each video being watched is one ffmpeg that only repackages. */
const MAX_VIDEOS = 48;
/** Converting pictures is real work: this many at once, leaving half the processor for the rest. */
const MAX_CONVERTED = Math.max(1, Math.floor(availableParallelism() / 2));

/** @returns {Promise<boolean>} whether ffmpeg runs here */
const hasFfmpeg = (ffmpegBin, spawnFn) => new Promise((resolve) => {
  const child = spawnFn(ffmpegBin, ['-hide_banner', '-version'], { stdio: 'ignore', windowsHide: true });
  child.on('error', () => resolve(false));
  child.on('close', (code) => resolve(code === 0));
});

/**
 * @param {{ settings: { enabled: boolean, dir: string, keepMs: number, maxBytes: number }, ffmpegBin: string,
 *   logger?: typeof defaultLogger, spawnFn?: typeof nodeSpawn }} opts
 * @returns null when it is off, or cannot work here (recordings then play through go2rtc, as before)
 */
export async function createKeptRecordings({ settings, ffmpegBin, logger = defaultLogger, spawnFn = nodeSpawn }) {
  if (!settings.enabled || !(await hasFfmpeg(ffmpegBin, spawnFn))) return null;
  let store;
  try {
    store = await createKeptStore({ dir: settings.dir, keepMs: settings.keepMs, maxBytes: settings.maxBytes, logger });
  } catch (err) {
    logger.warn(`Kept recordings are off: their folder cannot be used (${err.code ?? err.message}).`);
    return null;
  }
  let open = 0;
  let converted = 0;
  return Object.freeze({
    /**
     * @param {{ source: NonNullable<Awaited<ReturnType<ReturnType<typeof import('../nvr-service.js').createNvrService>['keptSource']>>>,
     *   from: number, to: number, until: number|null, isStrict: boolean, isConverted?: boolean, signal: AbortSignal }} ask
     *   isConverted: as H.264, for a browser that cannot play the camera's own video
     * @returns {Promise<{ start: number, output: import('node:stream').Readable, done: Promise<string>, stop: () => void }>}
     *   start: the clock second its first picture was recorded
     */
    async open({ source, signal, isConverted = false, ...span }) {
      if (open >= MAX_VIDEOS) throw new IsapiError('BUSY', 'The server is already playing as many recordings as it can. Close one to watch another.');
      if (isConverted && converted >= MAX_CONVERTED) throw new IsapiError('NO_CONVERT', 'The server is converting as many videos as it can. Try again in a moment.');
      const count = (n) => { open += n; if (isConverted) converted += n; };
      count(1);
      try {
        const found = await store.read({ key: source.key, origin: source.origin, leadSecs: source.leadSecs, signal, ...span });
        const video = remux({ ffmpegBin, format: source.format, hasSound: source.hasSound, isConverted, chunks: found.chunks, spawnFn });
        video.done.finally(() => { count(-1); found.leave(); });
        return { start: found.start, ...video };
      } catch (err) {
        count(-1);
        throw err;
      }
    },
    /** Drops what is kept of a recorder that was removed or changed. @param {string} nvrId */
    forgetRecorder: (nvrId) => store.forget((key) => key.startsWith(`${nvrId}:`)),
    usage: store.usage,
    stop: store.stop,
  });
}
