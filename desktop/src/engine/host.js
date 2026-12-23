// Starts the engine, starts it again when it stops by itself, and ends it (with its video server) when
// the app closes.
import net from 'node:net';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createBackend } from '../gateway/backend.js';

const START_MS = 45_000;
/** Above the engine's own limit for finishing videos that are being saved. */
const STOP_MS = 15_000;
const RESTART_MS = Object.freeze([1_000, 5_000, 15_000, 60_000]);
/** Running this long makes the next stop a first one again. */
const STEADY_MS = 5 * 60_000;

/** Free ports on this PC. @param {number} count @returns {Promise<number[]>} */
export async function freePorts(count) {
  const servers = await Promise.all(Array.from({ length: count }, () => new Promise((resolve, reject) => {
    const s = net.createServer().once('error', reject);
    s.listen(0, '127.0.0.1', () => resolve(s));
  })));
  const ports = servers.map((s) => s.address().port);
  await Promise.all(servers.map((s) => new Promise((r) => { s.close(r); })));
  return ports;
}

/** The engine's settings. Everything listens on this PC only. */
export function engineEnv({ dataDir, viewerDir, ffmpeg, key, secret, mediaPort, rtspPort }) {
  return {
    NODE_ENV: 'production',
    NVR_APP_HOST: '127.0.0.1', NVR_APP_PORT: '0', NVR_APP_DATA: dataDir, NVR_APP_AUTOCONNECT_PORT: '0',
    GO2RTC_API: `http://127.0.0.1:${mediaPort}`, NVR_APP_GO2RTC_RTSP_PORT: String(rtspPort), NVR_APP_STREAMS_ON_DISK: '0',
    GO2RTC_BIN: path.join(viewerDir, 'bin', 'go2rtc.exe'), NVR_APP_FFMPEG: ffmpeg,
    NVR_APP_TRUST_PROXY: '1', NVR_APP_PROXY_STRICT: '1', NVR_APP_PROXY_SECRET: secret, NVR_APP_JSON_KEY: key,
    NVR_APP_CPPLUS_VIDEO: '1', NVR_APP_CPPLUS_PLAYBACK: '1', NVR_APP_CPPLUS_WRITES: '1', NVR_APP_SERVER_LINK: '1', NVR_APP_LOCAL_SEARCH: '1',
  };
}

/**
 * @param {{ fork: () => { postMessage: Function, on: Function, kill: () => boolean }, viewerDir: string, dataDir: string,
 *   ffmpeg: string, key: string, memory: { get: Function, set: Function }, endMedia: (pid: number) => Promise<void>,
 *   logger: { info: Function, warn: Function, error: Function }, startMs?: number, stopMs?: number, restartMs?: readonly number[] }} deps
 *   fork: starts child.js; endMedia: ends a video server left over by an engine that crashed
 */
export function createEngineHost({
  fork, viewerDir, dataDir, ffmpeg, key, memory, endMedia, logger, startMs = START_MS, stopMs = STOP_MS, restartMs = RESTART_MS,
}) {
  let child = null;
  let backend = null;
  let closing = false;
  let failures = 0;
  let reason = '';
  let retry = null;

  async function endLeftOver() {
    const pid = memory.get('mediaPid');
    if (!pid) return;
    await endMedia(pid).catch((err) => logger.warn(`Leftover video server: ${err.message}`));
    memory.set('mediaPid', undefined);
  }

  function onExit(startedAt) {
    backend?.close();
    backend = null;
    child = null;
    if (closing) return;
    if (Date.now() - startedAt > STEADY_MS) failures = 0;
    const wait = restartMs[Math.min(failures, restartMs.length - 1)];
    failures += 1;
    logger.warn(`The engine stopped; it starts again in ${wait} ms.${reason ? ` ${reason}` : ''}`);
    retry = setTimeout(() => { start().catch((err) => logger.error(`Engine: ${err.message}`)); }, wait);
    retry.unref?.();
  }

  /** Starts it; resolves once it answers, or false when it could not start (it is then tried again). */
  async function start() {
    await endLeftOver();
    if (closing) return false;
    const [mediaPort, rtspPort] = await freePorts(2);
    const secret = randomBytes(32).toString('base64url');
    const mine = fork();
    child = mine;
    const startedAt = Date.now();
    return new Promise((resolve) => {
      const late = setTimeout(() => { reason = 'It took too long to start.'; mine.kill(); }, startMs);
      mine.on('message', (msg) => {
        if (msg?.type === 'failed') reason = String(msg.reason);
        if (msg?.type !== 'ready') return;
        clearTimeout(late);
        reason = '';
        if (msg.mediaPid) memory.set('mediaPid', msg.mediaPid);
        backend = createBackend({ base: `http://127.0.0.1:${msg.port}/`, name: 'The app', headers: { 'x-nvr-proxy-secret': secret } });
        logger.info('The engine is running.');
        resolve(true);
      });
      mine.on('exit', () => { clearTimeout(late); if (child === mine) onExit(startedAt); resolve(false); });
      mine.postMessage({ type: 'start', viewerDir, env: engineEnv({ dataDir, viewerDir, ffmpeg, key, secret, mediaPort, rtspPort }) });
    });
  }

  return Object.freeze({
    start,
    /** Where its requests go, or null while it is not running. */
    backend: () => backend,
    state: () => ({ running: backend !== null, reason }),
    /** Ends it; videos being saved are finished first. */
    async stop() {
      closing = true;
      clearTimeout(retry);
      const mine = child;
      if (mine) {
        await new Promise((resolve) => {
          const late = setTimeout(() => { mine.kill(); resolve(); }, stopMs);
          mine.on('exit', () => { clearTimeout(late); resolve(); });
          mine.postMessage({ type: 'stop' });
        });
      }
      await endLeftOver();
    },
  });
}
