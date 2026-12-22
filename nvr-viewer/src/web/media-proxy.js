import http from 'node:http';
import net from 'node:net';
import { fail } from './http-utils.js';
import { MEDIA_PUBLIC_PATH } from '../media/go2rtc.js';
import { LIVE_STREAM_RE } from '../media/live-stats.js';
import { createFrameWatcher, createOfferGuard } from '../media/ws-frames.js';
import { closeFrame, refusesWebrtc } from './media-access.js';

/** Only the player page and its scripts are exposed; the rest of go2rtc's API stays private. */
const PLAYER_FILES = new Set(['stream.html', 'video-stream.js', 'video-rtc.js']);
const WS_PATH = `${MEDIA_PUBLIC_PATH}/api/ws`;
/** go2rtc took the upgrade: its answer starts with this status line. */
const SWITCHED_RE = /^HTTP\/1\.[01] 101 /;
/**
 * Stream names this app registers: live (nvr-service streamName) and recordings' play sessions
 * (recordings/playback-streams.js). Anything else could make go2rtc open arbitrary sources.
 */
export const STREAM_NAME_RE = /^nvr_[a-f0-9]{8}_(?:\d{3,5}|pb_\d{1,3}_\d{9,11}_[a-f0-9]{6})$/;
const FORWARDED_WS_HEADERS = Object.freeze([
  'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol',
]);
const UPSTREAM_TIMEOUT_MS = 5000;

/** @param {import('node:stream').Duplex} socket @param {string} statusLine */
const refuseUpgrade = (socket, statusLine) => {
  socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
};

/**
 * Builds the raw upgrade request sent to go2rtc.
 * @param {URL} target @param {string} src @param {string} authorization
 * @param {import('node:http').IncomingHttpHeaders} headers
 * @returns {string}
 */
const upgradeRequest = (target, src, authorization, headers) => [
  `GET /api/ws?src=${encodeURIComponent(src)} HTTP/1.1`,
  `Host: ${target.host}`,
  'Connection: Upgrade',
  'Upgrade: websocket',
  `Authorization: ${authorization}`,
  ...FORWARDED_WS_HEADERS.filter((h) => typeof headers[h] === 'string').map((h) => `${h}: ${headers[h]}`),
  '', '',
].join('\r\n');

/**
 * Proxies the go2rtc player and its WebSocket under /media, adding go2rtc's
 * password so the browser never needs it.
 * @param {{ target: () => ({ apiUrl: string, authorization: string } | null) }} media
 * @param {{ ensureStream?: (name: string) => Promise<boolean>,
 *   stats?: ReturnType<typeof import('../media/live-stats.js').createLiveStats>|null,
 *   keeper?: { viewerJoined: (n: string) => void, viewerPlaying: (n: string) => void, viewerLeft: (n: string) => void,
 *     isWarm: (n: string) => boolean }|null }} [options]
 *   ensureStream re-registers a stream go2rtc forgot (it restarted while the page stayed open);
 *   stats times each live start; keeper hears when live players come and go (media/warm-keeper.js)
 */
export function createMediaProxy(media, { ensureStream = async () => true, stats = null, keeper = null } = {}) {
  /**
   * Times a live start from the browser's request to go2rtc's first video segment, and tells
   * the keeper about the player (and when its stream really plays). Recordings are left alone.
   */
  function watchLive(src, startedAt, upstream, socket) {
    if (!LIVE_STREAM_RE.test(src)) return;
    const timing = stats?.begin(src, { warm: keeper?.isWarm(src) ?? false, startedAt }) ?? null;
    keeper?.viewerJoined(src);
    socket.on('close', () => { timing?.close(); keeper?.viewerLeft(src); });
    if (!timing && !keeper) return;
    let binaries = 0;
    let finished = false;
    const finish = () => { finished = true; upstream.removeListener('data', feed); };
    const feed = createFrameWatcher({
      onStatus: (status) => {
        timing?.onStatus(status);
        if (status !== 101) finish();
      },
      onFrame: (opcode) => {
        timing?.onFrame(opcode);
        if (opcode === 2) binaries += 1;
        // The init segment, then the first video: the stream really plays.
        if (binaries === 2 && !finished) { finish(); keeper?.viewerPlaying(src); }
      },
    });
    upstream.on('data', feed);
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   * @returns {boolean} whether the request was for /media
   */
  function handleRequest(req, res, url) {
    if (!url.pathname.startsWith(`${MEDIA_PUBLIC_PATH}/`)) return false;
    const file = url.pathname.slice(MEDIA_PUBLIC_PATH.length + 1);
    if (req.method !== 'GET' || !PLAYER_FILES.has(file)) {
      fail(res, 404, 'Not found.', { code: 'NOT_FOUND' });
      return true;
    }
    const target = media.target();
    if (!target) {
      fail(res, 503, 'Live video is off.', { code: 'MEDIA_DOWN' });
      return true;
    }
    const upstream = http.get(`${target.apiUrl}/${file}`, {
      headers: { Authorization: target.authorization }, timeout: UPSTREAM_TIMEOUT_MS,
    }, (up) => {
      res.writeHead(up.statusCode ?? 502, {
        'Content-Type': up.headers['content-type'] ?? 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      up.pipe(res);
    });
    upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
    upstream.on('error', () => {
      if (!res.headersSent) fail(res, 502, 'Live video server did not answer.', { code: 'MEDIA_DOWN' });
      else res.destroy();
    });
    return true;
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:stream').Duplex} socket
   * @param {Buffer} head
   * @param {URL} url
   */
  /** live.lowLatency off (spec §9.4 step 6): what the player sends goes through a guard that refuses WebRTC. */
  function offerGuard(socket, upstream) {
    const guard = createOfferGuard({ onOffer: () => {
      upstream.destroy();
      socket.end(closeFrame(4403, 'low-latency video is off'));
    } });
    guard.pipe(upstream);
    return guard;
  }

  /**
   * @param {{ onLinked?: () => void }} [lease]  onLinked: called once go2rtc switched protocols (the stream
   *   really opened; media-access.js counts it then)
   */
  async function handleUpgrade(req, socket, head, url, { onLinked = () => {} } = {}) {
    const src = url.searchParams.get('src') ?? '';
    if (url.pathname !== WS_PATH || !STREAM_NAME_RE.test(src)) return refuseUpgrade(socket, '404 Not Found');
    const startedAt = Date.now();
    let gone = false;
    socket.on('close', () => { gone = true; });
    const known = await ensureStream(src).catch(() => false);
    if (gone) return undefined;
    // A play session that is not open must not become a lasting stream entry in go2rtc.
    if (!known && src.includes('_pb_')) return refuseUpgrade(socket, '404 Not Found');
    const target = media.target();
    if (!target) return refuseUpgrade(socket, '503 Service Unavailable');

    const api = new URL(target.apiUrl);
    const upstream = net.connect(Number(api.port) || 80, api.hostname, () => {
      watchLive(src, startedAt, upstream, socket);
      upstream.once('data', (chunk) => { if (SWITCHED_RE.test(String(chunk.subarray(0, 32)))) onLinked(); });
      upstream.write(upgradeRequest(api, src, target.authorization, req.headers));
      const toUpstream = refusesWebrtc(socket) ? offerGuard(socket, upstream) : upstream;
      if (head?.length) toUpstream.write(head);
      upstream.pipe(socket);
      socket.pipe(toUpstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    upstream.on('close', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
    return undefined;
  }

  return Object.freeze({ handleRequest, handleUpgrade, refuseUpgrade });
}
