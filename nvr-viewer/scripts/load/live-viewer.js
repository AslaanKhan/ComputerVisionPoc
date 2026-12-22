// One live tile, as the load test plays it: the /media WebSocket, go2rtc's MSE request, then the
// video frames until `holdMs` has passed. Read only: it watches a stream, it changes nothing.
import net from 'node:net';
import tls from 'node:tls';
import { randomBytes } from 'node:crypto';
import { clientTextFrame, createFrameWatcher } from '../../src/media/ws-frames.js';

/** No first video after this long counts as an error. */
export const FIRST_VIDEO_TIMEOUT_MS = 30_000;
const OPCODE_BINARY = 2;
const OPCODE_CLOSE = 8;
/**
 * What the test viewer says it can play: video only (H.264 and H.265, as a Chrome tile), so go2rtc
 * sends the camera's own video and never starts its sound conversion (ffmpeg) for the test.
 */
export const VIEWER_CODECS = 'avc1.640029,avc1.64002A,avc1.640033,hvc1.1.6.L153.B0';

/**
 * @typedef {{ stream: string, answerMs: number|null, firstVideoMs: number|null, bytes: number,
 *   frames: number, longestGapMs: number, playMs: number, error: string }} ViewerResult
 *   firstVideoMs: the second binary frame (after the init segment); longestGapMs: the longest wait
 *   between video frames after the first one (a stall); playMs: from the first video to the end
 */

/** The upgrade request for one stream. */
const upgrade = (url, stream, authorization) => [
  `GET ${url.pathname.replace(/\/$/, '')}/media/api/ws?src=${encodeURIComponent(stream)} HTTP/1.1`,
  `Host: ${url.host}`, 'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13',
  `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
  ...(authorization ? [`Authorization: ${authorization}`] : []), '', '',
].join('\r\n');

const connect = (url, insecure) => {
  const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  return url.protocol === 'https:'
    ? tls.connect({ host: url.hostname, port, servername: net.isIP(url.hostname) ? undefined : url.hostname, rejectUnauthorized: !insecure })
    : net.connect(port, url.hostname);
};

/**
 * Plays one stream for `holdMs` after its first video (or until it fails).
 * @param {{ appUrl: string, stream: string, holdMs: number, authorization?: string, insecure?: boolean }} opts
 * @returns {Promise<ViewerResult>} never rejects: failures are in `error`
 */
export function playStream({ appUrl, stream, holdMs, authorization = '', insecure = false }) {
  const url = new URL(appUrl);
  const t0 = performance.now();
  const ms = () => Math.round(performance.now() - t0);
  /** @type {ViewerResult} */
  const result = { stream, answerMs: null, firstVideoMs: null, bytes: 0, frames: 0, longestGapMs: 0, playMs: 0, error: '' };
  return new Promise((resolve) => {
    let binaries = 0;
    let lastVideo = 0;
    let done = false;
    const socket = connect(url, insecure);
    const finish = (error = '') => {
      if (done) return;
      done = true;
      clearTimeout(firstTimer);
      clearTimeout(holdTimer);
      if (error && !result.error) result.error = error;
      if (result.firstVideoMs !== null) result.playMs = ms() - result.firstVideoMs;
      socket.destroy();
      resolve(result);
    };
    let holdTimer = null;
    const firstTimer = setTimeout(() => finish(`no video within ${FIRST_VIDEO_TIMEOUT_MS / 1000} s`), FIRST_VIDEO_TIMEOUT_MS);
    const watch = createFrameWatcher({
      onStatus: (status) => {
        if (status !== 101) { finish(`the app answered ${status || 'something unreadable'}`); return; }
        result.answerMs = ms();
        socket.write(clientTextFrame(JSON.stringify({ type: 'mse', value: VIEWER_CODECS })));
      },
      onFrame: (opcode, length) => {
        if (opcode === OPCODE_CLOSE) { finish(result.firstVideoMs === null ? 'closed before any video' : 'closed while playing'); return; }
        if (opcode !== OPCODE_BINARY) return;
        binaries += 1;
        result.bytes += length;
        const now = ms();
        if (binaries >= 2) {
          result.frames += 1;
          if (lastVideo) result.longestGapMs = Math.max(result.longestGapMs, now - lastVideo);
          lastVideo = now;
        }
        if (binaries === 2) {
          result.firstVideoMs = now;
          clearTimeout(firstTimer);
          holdTimer = setTimeout(() => finish(), holdMs);
        }
      },
    });
    socket.on(url.protocol === 'https:' ? 'secureConnect' : 'connect', () => socket.write(upgrade(url, stream, authorization)));
    socket.on('data', watch);
    socket.on('error', (err) => finish(err.code ?? err.message));
    // Any close before the hold ends is a failure: the hold timer finishes first otherwise.
    socket.on('close', () => finish(result.firstVideoMs === null ? 'connection closed before any video' : 'closed while playing'));
  });
}
