// Keeps a sub stream running in go2rtc for a while after its last viewer leaves, so a tile that
// comes back soon (paging, another section, a layout change) starts without the recorder having
// to start the stream again. The hold is a WebSocket player of our own that asks go2rtc for the
// stream like a browser does and throws the video away.
//
// The hold attaches as soon as a viewer's stream has really played (its first video came), and
// stays attached while anyone watches: go2rtc stops a stream the moment its last player leaves,
// so a hold that only arrived after the viewer left would come too late. A start that never
// played (refused, wrong password, no video) is never held, so a failing recorder is not dialled
// again. Only sub streams of recorders that allow it (canKeep) are held; at most maxUnwatched
// per recorder run unwatched (the oldest goes first), and none while one of that recorder's main
// streams is watched: the office's upload is then for the big picture.
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { clientTextFrame, createFrameWatcher } from './ws-frames.js';
import { logger as defaultLogger } from '../logger.js';

/** What the go2rtc player asks for in a browser that plays H.264, H.265 and AAC. */
export const KEEPER_CODECS = 'avc1.640029,avc1.64002A,avc1.640033,hvc1.1.6.L153.B0,mp4a.40.2,mp4a.40.5,flac,opus';
/** Most streams of one recorder held with nobody watching (a 4 × 4 page). */
export const MAX_UNWATCHED_PER_RECORDER = 16;
const NAME_RE = /^nvr_(?<nvr>[a-f0-9]{8})_(?<cameraNo>\d{1,3})(?<type>\d{2})$/;
const SUB = '02';
const MAIN = '01';

const partsOf = (name) => NAME_RE.exec(name)?.groups ?? null;
const recorderOf = (name) => partsOf(name)?.nvr ?? null;

/**
 * @param {{ target: () => ({ apiUrl: string, authorization: string }|null), holdMs: number,
 *   canKeep?: (name: string) => boolean|Promise<boolean>, maxUnwatched?: number, connect?: typeof net.connect,
 *   logger?: typeof defaultLogger }} opts  holdMs 0 holds nothing
 *   canKeep may answer with a promise (a recorder read from Postgres): the hold is attached once it says
 *   yes, if the stream is still watched and not held by then; a lookup that fails holds nothing.
 */
export function createWarmKeeper({
  target, holdMs, canKeep = () => true, maxUnwatched = MAX_UNWATCHED_PER_RECORDER,
  connect = net.connect, logger = defaultLogger,
}) {
  const viewers = new Map(); // name -> count of browser players
  const holds = new Map(); // name -> { socket, timer, unwatchedSince }

  const watched = (name) => (viewers.get(name) ?? 0) > 0;
  const mainWatched = (nvr) => [...viewers.keys()].some((n) => watched(n) && partsOf(n)?.nvr === nvr && partsOf(n)?.type === MAIN);

  const release = (name) => {
    const hold = holds.get(name);
    if (!hold) return;
    holds.delete(name);
    clearTimeout(hold.timer);
    hold.socket.destroy();
  };

  /** Opens our own player on go2rtc for a stream. */
  function attach(name) {
    const where = target();
    if (!where) return;
    const api = new URL(where.apiUrl);
    const socket = connect(Number(api.port) || 80, api.hostname);
    const entry = { socket, timer: null, unwatchedSince: null };
    holds.set(name, entry);
    const watchAnswer = createFrameWatcher({
      onStatus: (status) => {
        if (status === 101) socket.write(clientTextFrame(JSON.stringify({ type: 'mse', value: KEEPER_CODECS })));
        else { logger.warn(`Could not keep ${name} running: go2rtc answered ${status || 'nothing'}.`); release(name); }
      },
      onFrame: () => {},
    });
    socket.on('connect', () => socket.write([
      `GET /api/ws?src=${encodeURIComponent(name)} HTTP/1.1`, `Host: ${api.host}`, 'Connection: Upgrade', 'Upgrade: websocket',
      'Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`, `Authorization: ${where.authorization}`, '', '',
    ].join('\r\n')));
    socket.on('data', watchAnswer);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => { if (holds.get(name) === entry) { clearTimeout(entry.timer); holds.delete(name); } });
  }

  /** Releases this recorder's oldest unwatched holds beyond the limit. */
  function trim(nvr) {
    const unwatched = [...holds.entries()]
      .filter(([n, h]) => recorderOf(n) === nvr && h.unwatchedSince !== null)
      .sort((a, b) => a[1].unwatchedSince - b[1].unwatchedSince);
    unwatched.slice(0, Math.max(0, unwatched.length - maxUnwatched)).forEach(([n]) => release(n));
  }

  /** Releases every unwatched hold of a recorder (one of its main streams is being watched). */
  const releaseUnwatched = (nvr) => [...holds.keys()].filter((n) => recorderOf(n) === nvr && !watched(n)).forEach(release);

  return Object.freeze({
    /** A browser player connected to a live stream. @param {string} name */
    viewerJoined(name) {
      viewers.set(name, (viewers.get(name) ?? 0) + 1);
      const parts = partsOf(name);
      if (parts?.type === MAIN) releaseUnwatched(parts.nvr);
      const hold = holds.get(name);
      if (hold) { clearTimeout(hold.timer); hold.timer = null; hold.unwatchedSince = null; }
    },

    /** A player's stream really plays (its first video came): attach our hold now. @param {string} name */
    viewerPlaying(name) {
      const holdable = () => holdMs > 0 && !holds.has(name) && watched(name);
      if (!holdable() || partsOf(name)?.type !== SUB) return undefined;
      const kept = canKeep(name);
      if (typeof kept?.then !== 'function') {
        if (kept) attach(name);
        return undefined;
      }
      return kept.then((yes) => { if (yes && holdable()) attach(name); }).catch((err) => {
        logger.warn(`Warm keeper: could not tell whether ${name} may be held (${err.message}); not held.`);
      });
    },

    /** A browser player of a live stream went away. @param {string} name */
    viewerLeft(name) {
      const left = Math.max(0, (viewers.get(name) ?? 0) - 1);
      if (left) { viewers.set(name, left); return; }
      viewers.delete(name);
      const hold = holds.get(name);
      if (!hold) return;
      const nvr = recorderOf(name);
      if (mainWatched(nvr)) { release(name); return; }
      hold.unwatchedSince = Date.now();
      hold.timer = setTimeout(() => release(name), holdMs);
      hold.timer.unref?.();
      trim(nvr);
    },

    /** Whether a stream is running with nobody watching it, kept by us. @param {string} name */
    isWarm: (name) => holds.has(name) && !watched(name),

    /** Streams kept running with nobody watching them. */
    status: () => [...holds.keys()].filter((n) => !watched(n)).sort().map((stream) => Object.freeze({ stream })),

    stop() {
      [...holds.keys()].forEach(release);
      viewers.clear();
    },
  });
}
