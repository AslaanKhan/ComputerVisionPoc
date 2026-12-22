// CP Plus live video over the private protocol (behind NVR_APP_CPPLUS_VIDEO). Serves each
// camera stream to go2rtc as DHAV over HTTP from a small server on the loopback address, with
// a random per-process token: go2rtc runs next to this app and is its reader (and the ffmpeg of a
// saved recording, which reads a download straight from here: clip-sources.js). ffmpeg (in
// go2rtc) reads the DHAV with its "dhav" demuxer and copies the camera's own video, so nothing
// is transcoded. Phase P1: recorders on this network (direct mode). Phase P2: recorders at
// other sites over their Auto Connect session (when a sub-link registry is given).
import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createLiveHub, DEFAULT_IDLE_MS } from './live-hub.js';
import { directSubChannel, openLiveStream, passiveLink } from './media.js';
import { autoConnectLink } from './sub-links.js';
import { keyframeToJpeg } from './keyframe-jpeg.js';
import { DEFAULT_SDK_PORT } from './manager.js';
import { IsapiError } from '../isapi/client.js';
import { splitStreamId } from '../drivers/shared.js';
import { logger as defaultLogger } from '../logger.js';

const PATH_RE = /^\/cpplus-live\/([a-f0-9]{8})\/(\d{3,5})$/;
/** A recording played back or downloaded (playback-sessions.js), named like its play stream. */
const RECORDED_PATH_RE = /^\/cpplus-playback\/([a-f0-9]{8})\/(nvr_[a-f0-9]{8}_pb_\d{1,3}_\d{9,11}_[a-f0-9]{6})$/;
/** A reader this far behind (go2rtc stalled) is dropped rather than buffered without end. */
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const SNAPSHOT_WAIT_MS = 12_000;
/**
 * At most this many videos at once from one recorder, by default (NVR_APP_CPPLUS_MAX_STREAMS).
 * Load test on a real CP Plus recorder, 2026-12-21: 1 and 2 plaintext main streams (1080p HEVC
 * at about 1 Mbit/s, 15 fps) ran 3 minutes each with no gap over 1 s, no lost frame and the
 * recorder healthy. 3 and 4 streams were not tested. On 2026-12-21 the user chose to drop the
 * limit, as with Hikvision, so the default is the ceiling (16): one stream per camera and
 * quality, shared by every viewer. Set NVR_APP_CPPLUS_MAX_STREAMS to bring a limit back.
 */
export const DEFAULT_MAX_STREAMS = 16;
/** Streams of one recorder start one after another, this long after the previous first picture. */
export const START_GAP_MS = 1_000;
/** How long a refused live stream's reason is kept for the tile to ask about. */
const PROBLEM_KEEP_MS = 120_000;
/** On shutdown, how long to wait for the recorder to answer the stops before giving up. */
const SHUTDOWN_WAIT_MS = 4_000;
/** Stream 01 = main, 02 = sub, 03 = the recorder's extra stream. */
const MAX_STREAM_TYPE = 3;

/**
 * Whether this feature serves a recorder's video: a CP Plus on this network, and, with
 * `autoConnect`, a CP Plus at another site by its Registration ID (also one saved with brand
 * "auto" once it has registered as a CP Plus).
 * @param {object|null} nvr
 * @param {{ autoConnect?: boolean, registered?: (registrationId: string) => boolean }} [opts]
 * @returns {boolean}
 */
export function servesRecorder(nvr, { autoConnect = false, registered = () => false } = {}) {
  if (!nvr) return false;
  if (!nvr.registrationId) return nvr.vendor === 'cpplus' && Boolean(nvr.host);
  if (!autoConnect) return false;
  return nvr.vendor === 'cpplus' || (nvr.vendor === 'auto' && registered(nvr.registrationId));
}

/**
 * Which streams share one limit: one device's. An Auto Connect recorder is one device per
 * Registration ID, however many saved records name it; any other recorder is its record.
 * @param {{ id: string, registrationId?: string }} nvr @returns {string}
 */
export const limitGroupOf = (nvr) => (nvr.registrationId ? `auto-connect:${nvr.registrationId}` : nvr.id);

/** "101" -> channel 0 main, "102" -> channel 0 sub. @param {string} streamId */
export function channelOf(streamId) {
  const { cameraNo, streamType } = splitStreamId(streamId);
  if (!/^\d{3,5}$/.test(String(streamId)) || cameraNo < 1 || streamType < 1 || streamType > MAX_STREAM_TYPE) {
    throw new IsapiError('NOT_FOUND', 'Invalid stream id.');
  }
  return Object.freeze({ channel: cameraNo - 1, stream: streamType - 1 });
}

const NO_PICTURE_YET = "The camera hasn't sent a picture yet. Try again in a moment.";

/** The live hub's key of one recorder stream; it changes when the recorder is edited. */
const streamKey = (nvr, streamId) => `${nvr.id}:${nvr.updatedAt ?? ''}:${streamId}`;

/** Why a still picture could not be taken: every video place of the recorder is in use. */
export const snapshotBusyError = (count) => new IsapiError(
  'BUSY', `No picture: this recorder is already sending ${count} video${count === 1 ? '' : 's'}, its most at once. Close a camera and try again.`,
);

/**
 * Which stream a still picture of `streamId` is taken from: the stream itself when it already
 * has a picture, else another quality of the same camera that has one, else the stream itself.
 * @param {ReadonlyArray<{ key: string, hasPicture?: boolean }>} running  the hub's status
 * @param {object} nvr @param {string} streamId @returns {string}
 */
export function pictureSource(running, nvr, streamId) {
  const { cameraNo, streamType } = splitStreamId(streamId);
  const others = [1, 2, 3].filter((t) => t !== streamType).map((t) => `${cameraNo}0${t}`);
  const ready = new Set(running.filter((s) => s.hasPicture).map((s) => s.key));
  return [streamId, ...others].find((id) => ready.has(streamKey(nvr, id))) ?? streamId;
}

/**
 * When the stream `key` is waiting for a place: how many streams of its recorder hold one;
 * null when it is not waiting.
 * @param {ReadonlyArray<{ key: string, group: string, waiting: boolean }>} running @param {string} key
 * @returns {number|null}
 */
function waitingForPlace(running, key) {
  const mine = running.find((s) => s.key === key);
  if (!mine?.waiting) return null;
  return running.filter((s) => s.group === mine.group && !s.waiting).length;
}

/** Constant-time token comparison. */
const sameToken = (given, token) => {
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * @param {{ store: { get: (id: string) => object|null },
 *   cpplus: { acquire: (nvr: object) => Promise<import('./session.js').CpplusSession>,
 *     registeredSession?: (registrationId: string) => object|null },
 *   subLinks?: ReturnType<typeof import('./sub-links.js').createSubLinkRegistry> | null,
 *   ffmpegBin?: string, host?: string, port?: number, token?: string, idleMs?: number,
 *   maxStreams?: number, startGapMs?: number, subLinkTls?: boolean,
 *   openStream?: typeof openLiveStream, subChannelFor?: (nvr: object) => import('./media.js').SubChannelProvider,
 *   toJpeg?: typeof keyframeToJpeg, logger?: typeof defaultLogger }} deps  subLinks: the Auto
 *   Connect listener's sub-link registry (Auto Connect recorders are served only with it);
 *   subLinkTls: Auto Connect sub-links over TLS (NVR_APP_CPPLUS_SUBLINK_TLS; default on);
 *   openStream/subChannelFor/toJpeg: for tests
 */
export function createCpplusVideo({
  store, cpplus, subLinks = null, ffmpegBin = 'ffmpeg', host = '127.0.0.1', port = 0,
  token = randomBytes(24).toString('base64url'), idleMs = DEFAULT_IDLE_MS,
  maxStreams = DEFAULT_MAX_STREAMS, startGapMs = START_GAP_MS, subLinkTls = true,
  snapshotWaitMs = SNAPSHOT_WAIT_MS,
  openStream = openLiveStream, toJpeg = keyframeToJpeg,
  subChannelFor = (nvr) => directSubChannel({ host: nvr.host, port: Number(nvr.sdkPort) || DEFAULT_SDK_PORT }),
  logger = defaultLogger,
}) {
  const hub = createLiveHub({ idleMs, maxPerGroup: maxStreams, startGapMs, logger });
  const serves = (nvr) => servesRecorder(nvr, {
    autoConnect: Boolean(subLinks),
    registered: (id) => Boolean(cpplus.registeredSession?.(id)),
  });
  /**
   * How a stream's video connection is made: a dial-back sub-link (Auto Connect; over TLS with
   * subLinkTls, checked against the record's pin as it is when the link binds) or a direct dial.
   */
  const linkFor = (nvr, { recorded = false } = {}) => (nvr.registrationId
    ? autoConnectLink({
      registry: subLinks, registrationId: nvr.registrationId, logger,
      encryption: subLinkTls ? { pinned: async () => (await store.get(nvr.id))?.tlsPin ?? '' } : null,
    })
    : passiveLink(subChannelFor(nvr), { release: recorded }));
  /** Serves recorded video on the loopback (playback-sessions.js attaches it); null = none. */
  let recordedHandler = null;
  /** "nvrId:streamId" -> { message, at }: why a live stream was refused, for the tile. */
  const problems = new Map();
  /** Streams opened and not yet fully over (their stop may still be on its way). */
  const opened = new Set();
  let listening = false;

  /**
   * Joins a recorder stream; the stream key changes when the recorder is edited. Streams of
   * one recorder share its limit and start one after another.
   * @param {object} nvr @param {string} streamId @param {object} reader @param {{ brief?: boolean }} [opts]
   */
  const join = (nvr, streamId, reader, { brief = false } = {}) => {
    const { channel, stream } = channelOf(streamId);
    const key = streamKey(nvr, streamId);
    const open = async () => {
      const session = await cpplus.acquire(nvr);
      const live = await openStream({ session, channel, stream, link: linkFor(nvr), logger });
      opened.add(live);
      Promise.resolve(live.finished).finally(() => opened.delete(live));
      logger.info(`CP Plus video: started camera ${channel + 1} (${stream ? 'sub' : 'main'}) on ${nvr.name ?? nvr.id}.`);
      live.once('close', (err) => logger.info(`CP Plus video: camera ${channel + 1} on ${nvr.name ?? nvr.id} stopped${err ? ` (${err.message})` : ''}.`));
      return live;
    };
    return hub.join(key, open, reader, { group: limitGroupOf(nvr), brief });
  };

  /**
   * One go2rtc reader: DHAV packets as they come, until the stream ends or go2rtc leaves. Sound
   * packets only for a reader that asked for them (`withSound`: the camera's audio is enabled).
   */
  function serveLive(req, res, nvr, streamId, withSound) {
    let leave = () => {};
    let soundNoted = false;
    const reader = {
      onPacket(packet) {
        if (packet.audio && !withSound) return;
        if (packet.audio && !soundNoted) {
          soundNoted = true;
          logger.info(`CP Plus video: sound (${packet.audioCodec ?? 'unknown codec'}) on stream ${streamId} of ${nvr.name ?? nvr.id}.`);
        }
        if (!res.headersSent) {
          problems.delete(`${nvr.id}:${streamId}`);
          res.writeHead(200, { 'Content-Type': 'video/x-dhav', 'Cache-Control': 'no-store' });
        }
        if (res.writableLength > MAX_BUFFERED_BYTES) { res.destroy(); leave(); return; }
        res.write(packet.dhav);
      },
      onEnd(err) {
        if (res.headersSent) { res.end(); return; }
        logger.warn(`CP Plus video: camera stream ${streamId} on ${nvr.name ?? nvr.id} did not start: ${err?.message ?? 'ended'}`);
        const busy = err?.code === 'BUSY';
        if (busy) problems.set(`${nvr.id}:${streamId}`, Object.freeze({ message: err.message, at: Date.now() }));
        res.writeHead(busy ? 503 : 502).end();
      },
    };
    res.on('close', () => leave());
    leave = join(nvr, streamId, reader);
  }

  async function handleRecorded(req, res, url, match) {
    if (!sameToken(url.searchParams.get('token'), token)) { res.writeHead(403).end(); return; }
    const nvr = await store.get(match[1]);
    if (!recordedHandler || !serves(nvr)) { res.writeHead(404).end(); return; }
    recordedHandler(req, res, nvr, match[2]);
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://local');
    const recorded = req.method === 'GET' ? RECORDED_PATH_RE.exec(url.pathname) : null;
    if (recorded) { await handleRecorded(req, res, url, recorded); return; }
    const match = req.method === 'GET' ? PATH_RE.exec(url.pathname) : null;
    if (!match) { res.writeHead(404).end(); return; }
    if (!sameToken(url.searchParams.get('token'), token)) { res.writeHead(403).end(); return; }
    const nvr = await store.get(match[1]);
    if (!serves(nvr)) { res.writeHead(404).end(); return; }
    try {
      serveLive(req, res, nvr, match[2], url.searchParams.get('audio') === '1');
    } catch (err) {
      if (!res.headersSent) res.writeHead(err?.code === 'NOT_FOUND' ? 404 : 500).end();
    }
  }

  // A recorder that could not be read is answered 500, never left hanging.
  const server = http.createServer((req, res) => handle(req, res).catch(() => {
    if (!res.headersSent) res.writeHead(500).end();
  }));

  return Object.freeze({
    servesRecorder: serves,

    /** @returns {Promise<boolean>} false when the loopback server could not listen */
    start: () => new Promise((resolve) => {
      server.once('error', (err) => {
        logger.warn(`CP Plus video could not start (${err.code ?? err.message}); CP Plus cameras use RTSP.`);
        resolve(false);
      });
      server.listen(port, host, () => { listening = true; resolve(true); });
    }),

    /** Whether the loopback server is up (otherwise CP Plus cameras keep using RTSP). */
    get ready() { return listening; },

    /** Stops every stream, waits (a little) for the recorder to answer the stops, and closes. */
    stop: async () => {
      hub.stop();
      server.closeAllConnections?.();
      listening = false;
      const closed = new Promise((resolve) => server.close(() => resolve()));
      let timer;
      const giveUp = new Promise((resolve) => { timer = setTimeout(resolve, SHUTDOWN_WAIT_MS); timer.unref?.(); });
      await Promise.race([Promise.all([...opened].map((live) => live.finished)), giveUp]);
      clearTimeout(timer);
      await closed;
    },

    /**
     * go2rtc source for one camera stream. The token is masked in logs by go2rtc.js.
     * @param {string} nvrId @param {string} streamId @param {{ audio?: boolean }} [opts]  audio: with
     *   the camera's sound (only where its Encode.AudioEnable is on) @returns {string}
     */
    liveSource(nvrId, streamId, { audio = false } = {}) {
      const { port: bound } = server.address();
      const path = `/cpplus-live/${encodeURIComponent(nvrId)}/${encodeURIComponent(streamId)}`;
      const query = `token=${encodeURIComponent(token)}${audio ? '&audio=1' : ''}`;
      // The camera's sound (G.711 most of the time) becomes AAC for the browser, as for ISUP.
      return `ffmpeg:http://${host}:${bound}${path}?${query}#input=cpplus#video=copy${audio ? '#audio=aac' : ''}`;
    },

    /**
     * A still picture: the next keyframe (or the current one of a running stream) as JPEG.
     * @param {object} nvr @param {string} streamId @param {{ signal?: AbortSignal }} [opts]
     * @returns {Promise<Buffer>}
     */
    async snapshot(nvr, streamId, { signal } = {}) {
      if (signal?.aborted) throw new IsapiError('CANCELLED');
      channelOf(streamId); // a bad stream id fails here, before anything starts
      const source = pictureSource(hub.status(), nvr, streamId);
      const tooSlow = () => {
        const busy = waitingForPlace(hub.status(), streamKey(nvr, source));
        return busy === null ? new IsapiError('TIMEOUT', NO_PICTURE_YET) : snapshotBusyError(busy);
      };
      const keyframe = await new Promise((resolve, reject) => {
        let leave = () => {};
        let done = false;
        const settle = (fn, value) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          queueMicrotask(() => leave());
          fn(value);
        };
        const onAbort = () => settle(reject, new IsapiError('CANCELLED'));
        const timer = setTimeout(() => settle(reject, tooSlow()), snapshotWaitMs);
        signal?.addEventListener('abort', onAbort, { once: true });
        // A still picture reuses a running stream's keyframe (this camera's other quality too);
        // otherwise it counts towards the recorder's limit for its short life, waiting for a
        // free place if needed.
        leave = join(nvr, source, {
          onPacket: (packet) => { if (packet.keyframe) settle(resolve, packet); },
          onEnd: (err) => settle(reject, err instanceof IsapiError ? err : new IsapiError('UNREACHABLE', err?.message)),
        }, { brief: true });
      });
      return toJpeg(keyframe, { ffmpegBin, signal });
    },

    /** Streams running now, for diagnostics. */
    status: () => hub.status(),

    /**
     * The media link a recorded stream of this recorder uses: the same as live video, except
     * that on this network its connection is given back (DeleteObject) after the stop.
     * @param {object} nvr @returns {import('./media.js').MediaLink}
     */
    recordedLink: (nvr) => linkFor(nvr, { recorded: true }),

    /**
     * Runs a recorded stream (playback-sessions.js) under the recorder's own stream limit and
     * gentle start, like a live one. Same contract as live-hub.js join().
     * @param {object} nvr @param {string} key @param {() => Promise<object>} open @param {object} reader
     * @param {{ lingerMs?: number }} [opts]
     */
    joinRecorded(nvr, key, open, reader, { lingerMs } = {}) {
      const tracked = async () => {
        const live = await open();
        opened.add(live);
        Promise.resolve(live.finished).finally(() => opened.delete(live));
        return live;
      };
      return hub.join(`recorded:${key}`, tracked, reader, { group: limitGroupOf(nvr), lingerMs });
    },

    /** @param {(req: object, res: object, nvr: object, name: string) => void} handler */
    attachRecorded(handler) { recordedHandler = handler; },

    /**
     * go2rtc source for a recorded stream: played back (`#input=cpplusrec`, read at the pace
     * of its packet times) or downloaded for saving (`#input=cpplus`, as fast as it comes).
     * @param {string} nvrId @param {string} name  the play stream's name
     * @param {{ download?: boolean, audio?: boolean }} [opts] @returns {string}
     */
    recordedSource(nvrId, name, { download = false, audio = false } = {}) {
      const { port: bound } = server.address();
      const path = `/cpplus-playback/${encodeURIComponent(nvrId)}/${encodeURIComponent(name)}`;
      const input = download ? 'cpplus' : 'cpplusrec';
      return `ffmpeg:http://${host}:${bound}${path}?token=${encodeURIComponent(token)}#input=${input}#video=copy${audio ? '#audio=aac' : ''}`;
    },

    /**
     * Why a recorder's live stream was refused lately (the recorder already sends its most
     * videos), in plain words for the tile; null when there is nothing to say.
     * @param {string} nvrId @param {string} streamId @returns {string|null}
     */
    liveProblem(nvrId, streamId) {
      const problem = problems.get(`${nvrId}:${streamId}`);
      if (!problem || Date.now() - problem.at > PROBLEM_KEEP_MS) return null;
      return problem.message;
    },
  });
}
