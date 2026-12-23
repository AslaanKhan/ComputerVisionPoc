import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { httpRequest } from '../http/request.js';
import { logger as defaultLogger } from '../logger.js';
import { webrtcYaml } from './webrtc-config.js';
import { readRtspPort } from './rtsp-port.js';

const START_POLL_MS = 250;
const START_ATTEMPTS = 24;
const PING_TIMEOUT_MS = 1500;
const REGISTER_TIMEOUT_MS = 3000;
const CREDENTIAL_BYTES = 18;
/** A still picture waits for the stream's next keyframe (every 1 to 4 s on most cameras). */
const FRAME_TIMEOUT_MS = 8000;
/** Where the browser reaches go2rtc: through this app's /media proxy, never directly. */
export const MEDIA_PUBLIC_PATH = '/media';

/** @typedef {{ running: boolean, reason: string, url: string, lowLatency: boolean }} MediaStatus */
/** @typedef {{ username: string, password: string }} Credentials */

/** @returns {Credentials} fresh random API credentials (base64url, safe inside YAML quotes) */
export const randomCredentials = () => Object.freeze({
  username: `nvrapp_${randomBytes(6).toString('hex')}`,
  password: randomBytes(CREDENTIAL_BYTES).toString('base64url'),
});

/**
 * Hides user:password@ in URLs and token query values (plain or URL-encoded) before they
 * reach the log. @param {string} text @returns {string}
 */
export const redactUrls = (text) => text
  .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@')
  .replace(/([?&]token=)[^&#\s"']+/gi, '$1***')
  .replace(/((?:%3F|%26)token%3D)[^%&#\s"']+/gi, '$1***');

/**
 * ffmpeg input for the ISUP gateway's MPEG-PS: the format is named, so ffmpeg does not
 * spend seconds guessing it, and the probe is kept small for a quick first picture.
 */
export const ISUP_INPUT = '-fflags nobuffer -flags low_delay -f mpeg -probesize 262144 -analyzeduration 1000000 -i {input}';

/**
 * ffmpeg input for a recording played back through the ISUP gateway. `-re` reads it at the
 * video's own pace: a recorder may send a recording faster than real time, and go2rtc's player
 * would then speed up to catch up with the end of what it has.
 */
export const ISUP_PLAYBACK_INPUT = '-re -f mpeg -probesize 1000000 -analyzeduration 2000000 -i {input}';

/**
 * ffmpeg input for CP Plus live video over the private protocol (src/cpplus/live-video.js):
 * the recorder's own packets as DHAV, read by ffmpeg's "dhav" demuxer, which takes the
 * timestamps from the packets. Every stream starts at a keyframe with its parameter sets.
 */
export const CPPLUS_INPUT = '-fflags nobuffer -flags low_delay -f dhav -probesize 500000 -analyzeduration 500000 -i {input}';

/**
 * ffmpeg input for a CP Plus recording played back over the private protocol
 * (src/cpplus/playback-sessions.js). `-re` reads it at the pace of its packet times, as for
 * ISUP playback; at another speed the app retimes the packets (src/cpplus/retime.js), so the
 * picture moves at that speed.
 */
export const CPPLUS_PLAYBACK_INPUT = '-re -f dhav -probesize 500000 -analyzeduration 1000000 -i {input}';

/**
 * NVR_APP_FAST_PROBE=1: the same inputs with a shorter first look (64 KB, 0.3 s / 0.2 s), which
 * saves part of a second per start when the recorder sends a keyframe at once. Not tried on a
 * real recorder yet: a stream whose first keyframe comes later may start without its size known.
 * (`-analyzeduration 0` is not used: ffmpeg reads 0 as "its default", 5 s.)
 */
export const ISUP_INPUT_FAST = '-fflags nobuffer -flags low_delay -f mpeg -probesize 65536 -analyzeduration 300000 -i {input}';
export const CPPLUS_INPUT_FAST = '-fflags nobuffer -flags low_delay -f dhav -probesize 65536 -analyzeduration 200000 -i {input}';

/**
 * go2rtc config: API on localhost only and password protected (also for localhost
 * callers: local_auth), WebRTC off unless `webrtc.enabled` (NVR_APP_WEBRTC, webrtc-config.js).
 * RTSP listens on the container's loopback only: the H.264 fallback (for browsers that cannot
 * play H.265) reads the stream back from it. Browsers play streams over the API's WebSocket
 * (MSE, and WebRTC's signalling when it is on), proxied by this app.
 * @param {string} listen  host:port
 * @param {Credentials} credentials
 * @param {{ fastProbe?: boolean, webrtc?: import('./webrtc-config.js').WebrtcSettings|null }} [opts]
 *   fastProbe: NVR_APP_FAST_PROBE; webrtc: low-delay live video (off when missing)
 * @returns {string}
 */
export function buildGo2rtcConfig(listen, { username, password }, { fastProbe = false, webrtc = null, rtspPort = readRtspPort() } = {}) {
  return [
    'api:',
    `  listen: "${listen}"`,
    `  username: "${username}"`,
    `  password: "${password}"`,
    '  local_auth: true',
    'rtsp:',
    `  listen: "127.0.0.1:${rtspPort}"`,
    ...webrtcYaml(webrtc),
    'ffmpeg:',
    `  isup: "${fastProbe ? ISUP_INPUT_FAST : ISUP_INPUT}"`,
    `  isuppb: "${ISUP_PLAYBACK_INPUT}"`,
    `  cpplus: "${fastProbe ? CPPLUS_INPUT_FAST : CPPLUS_INPUT}"`,
    `  cpplusrec: "${CPPLUS_PLAYBACK_INPUT}"`,
    'log:',
    '  level: warn',
    '',
  ].join('\n');
}

/**
 * go2rtc runs "ffmpeg" from the PATH. When this app has its own copy (the desktop app), its folder comes
 * first there. Undefined leaves the environment as it is.
 * @param {string} ffmpegBin @param {NodeJS.ProcessEnv} [env] @returns {NodeJS.ProcessEnv|undefined}
 */
export function envWithFfmpeg(ffmpegBin, env = process.env) {
  if (!ffmpegBin || !path.isAbsolute(ffmpegBin)) return undefined;
  const name = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'; // Windows writes "Path"
  return { ...env, [name]: [path.dirname(ffmpegBin), env[name]].filter(Boolean).join(path.delimiter) };
}

/**
 * Starts (or attaches to) a local go2rtc and registers camera streams with it.
 * @param {{ binPath: string, apiUrl: string, configPath: string, credentials?: Credentials,
 *           request?: typeof httpRequest, spawnFn?: typeof spawn, logger?: typeof defaultLogger, fastProbe?: boolean,
 *           webrtc?: import('./webrtc-config.js').WebrtcSettings|null, streamsOnDisk?: boolean, ffmpegBin?: string }} options
 *   webrtc: low-delay live video; status() then says `lowLatency: true` while go2rtc runs
 *   streamsOnDisk: go2rtc writes every stream it is given into its config file, with the recorder's password
 *   in the address. False makes that file read-only first, so streams live in go2rtc's memory only.
 */
export function createMediaServer({
  binPath, apiUrl, configPath, credentials = randomCredentials(),
  request = httpRequest, spawnFn = spawn, logger = defaultLogger, fastProbe = false, webrtc = null, streamsOnDisk = true, ffmpegBin = '',
}) {
  const env = envWithFfmpeg(ffmpegBin);
  let child = null;
  let running = false;
  let reason = 'Media server not started yet.';
  const authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`;
  const headers = Object.freeze({ Authorization: authorization });

  // Only a go2rtc this app started, with the config it wrote, has WebRTC set up as asked; one
  // that was already running (attached to) keeps whatever config it was started with.
  let lowLatencyOn = false;
  /** @returns {MediaStatus} */
  const status = () => Object.freeze({ running, reason, url: MEDIA_PUBLIC_PATH, lowLatency: running && lowLatencyOn });

  const stopped = (why) => {
    running = false;
    reason = why;
    child = null;
  };

  const ping = async () => {
    try {
      return (await request({ url: `${apiUrl}/api`, headers, timeoutMs: PING_TIMEOUT_MS })).status === 200;
    } catch {
      return false;
    }
  };

  /** Writes go2rtc's config; read-only with streamsOnDisk off, so it cannot add passwords to it. */
  const writeConfig = async () => {
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    if (!streamsOnDisk) await fs.rm(configPath, { force: true });
    await fs.writeFile(configPath, buildGo2rtcConfig(new URL(apiUrl).host, credentials, { fastProbe, webrtc }), { mode: 0o600 });
    if (!streamsOnDisk) await fs.chmod(configPath, 0o400);
  };

  /** Whether go2rtc knows a stream (it forgets them all when it restarts). @param {string} name */
  const hasStream = async (name) => {
    if (!running) return false;
    try {
      const url = `${apiUrl}/api/streams?src=${encodeURIComponent(name)}`;
      return (await request({ url, headers, timeoutMs: REGISTER_TIMEOUT_MS })).status === 200;
    } catch {
      return false;
    }
  };

  const waitUntilUp = async () => {
    for (let i = 0; i < START_ATTEMPTS; i += 1) {
      if (!child) return false; // the process already failed or exited
      if (await ping()) return true;
      await delay(START_POLL_MS);
    }
    return false;
  };

  return Object.freeze({
    status,

    /** For the /media proxy: where go2rtc is and how to log in, or null while it is down. */
    target: () => (running ? Object.freeze({ apiUrl, authorization }) : null),

    /** @returns {Promise<MediaStatus>} */
    async start() {
      if (await ping()) {
        running = true;
        reason = '';
        return status();
      }
      if (!existsSync(binPath)) {
        reason = 'go2rtc is not installed, so live video is off (snapshots still work). Run "npm run setup".';
        return status();
      }
      await writeConfig();
      child = spawnFn(binPath, ['-config', configPath], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...(env ? { env } : {}) });
      child.stdout?.on('data', (d) => logger.info(`[go2rtc] ${redactUrls(String(d).trim())}`));
      child.stderr?.on('data', (d) => logger.warn(`[go2rtc] ${redactUrls(String(d).trim())}`));
      child.on('error', (err) => {
        logger.error(`go2rtc could not run: ${err.message}`);
        stopped(`go2rtc could not run (${err.code ?? err.message}).`);
      });
      child.on('exit', (code) => stopped(`go2rtc stopped (exit code ${code}).`));
      const up = await waitUntilUp();
      if (!child) return status(); // failed or exited while starting; reason already set
      running = up;
      lowLatencyOn = up && Boolean(webrtc?.enabled);
      reason = up ? '' : `go2rtc did not start. Check that ${new URL(apiUrl).host} is free.`;
      return status();
    },

    /**
     * @param {string} name
     * @param {string|string[]} source  e.g. an rtsp:// URL; with several, go2rtc gives each
     *   viewer the first whose codec its browser can play
     * @returns {Promise<boolean>}
     */
    async registerStream(name, source) {
      if (!running) return false;
      const srcs = (Array.isArray(source) ? source : [source]).map((s) => `&src=${encodeURIComponent(s)}`).join('');
      const url = `${apiUrl}/api/streams?name=${encodeURIComponent(name)}${srcs}`;
      try {
        const res = await request({ method: 'PUT', url, headers, timeoutMs: REGISTER_TIMEOUT_MS });
        // It adds the stream first and then fails to save it to the read-only file (400).
        return res.status < 300 || (!streamsOnDisk && res.status === 400 && hasStream(name));
      } catch (err) {
        logger.warn(`Could not register stream ${name}: ${redactUrls(err.message)}`);
        return false;
      }
    },

    hasStream,

    /** Forgets a stream (and stops its source). @param {string} name @returns {Promise<boolean>} */
    async removeStream(name) {
      if (!running) return false;
      try {
        const url = `${apiUrl}/api/streams?src=${encodeURIComponent(name)}`;
        return (await request({ method: 'DELETE', url, headers, timeoutMs: REGISTER_TIMEOUT_MS })).status < 300;
      } catch {
        return false;
      }
    },

    /**
     * How many players are watching a stream: 0 also when go2rtc does not know it; null when
     * go2rtc could not be asked. @param {string} name @returns {Promise<number|null>}
     */
    async streamConsumers(name) {
      if (!running) return null;
      try {
        const url = `${apiUrl}/api/streams?src=${encodeURIComponent(name)}`;
        const res = await request({ url, headers, timeoutMs: REGISTER_TIMEOUT_MS });
        if (res.status === 404) return 0;
        if (res.status !== 200) return null;
        const consumers = JSON.parse(String(res.body))?.consumers;
        return Array.isArray(consumers) ? consumers.length : 0;
      } catch {
        return null;
      }
    },

    /**
     * A still picture of a stream that is running (go2rtc waits for its next keyframe and makes a
     * JPEG of it with ffmpeg, scaled to `width`). Only ask for streams that have viewers: for
     * any other, go2rtc would start the stream on the recorder. Null when there is none.
     * @param {string} name @param {{ width?: number }} [opts] @returns {Promise<Buffer|null>}
     */
    async frameJpeg(name, { width } = {}) {
      if (!running) return null;
      const size = Number.isInteger(width) && width > 0 ? `&width=${width}` : '';
      try {
        const url = `${apiUrl}/api/frame.jpeg?src=${encodeURIComponent(name)}${size}`;
        const res = await request({ url, headers, timeoutMs: FRAME_TIMEOUT_MS });
        const body = res.body;
        return res.status === 200 && Buffer.isBuffer(body) && body[0] === 0xff && body[1] === 0xd8 ? body : null;
      } catch {
        return null;
      }
    },

    /** go2rtc's process id while this app runs it, else null. */
    pid: () => child?.pid ?? null,

    stop() {
      child?.kill();
    },
  });
}
