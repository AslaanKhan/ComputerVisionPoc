// Keeps a sub stream running in go2rtc for a while after its last viewer leaves, so a tile that
// comes back soon (paging, another section, a layout change) starts at once instead of waiting
// for the recorder to start the stream again. The hold is a WebSocket player of our own that
// asks go2rtc for the stream like a browser does and throws the video away.
//
// Only sub streams are held (they are small), never for recorders that cannot (canKeep), and a
// main stream starting on a recorder lets go of that recorder's held streams at once: the
// office's upload is then for the big picture.
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { clientTextFrame, createFrameWatcher } from './ws-frames.js';
import { logger as defaultLogger } from '../logger.js';

/** What the go2rtc player asks for in a browser that plays H.264, H.265 and AAC. */
export const KEEPER_CODECS = 'avc1.640029,avc1.64002A,avc1.640033,hvc1.1.6.L153.B0,mp4a.40.2,mp4a.40.5,flac,opus';
/** A viewer that comes back takes over; the hold ends this long after, once its player is attached. */
export const HANDOFF_MS = 5_000;
const NAME_RE = /^nvr_(?<nvr>[a-f0-9]{8})_(?<cameraNo>\d{1,3})(?<type>\d{2})$/;
const SUB = '02';
const MAIN = '01';

/**
 * @param {{ target: () => ({ apiUrl: string, authorization: string }|null), holdMs: number,
 *   canKeep?: (name: string) => boolean, handoffMs?: number, connect?: typeof net.connect,
 *   logger?: typeof defaultLogger }} opts  holdMs 0 holds nothing
 */
export function createWarmKeeper({
  target, holdMs, canKeep = () => true, handoffMs = HANDOFF_MS, connect = net.connect, logger = defaultLogger,
}) {
  const viewers = new Map(); // name -> count of browser players
  const holds = new Map(); // name -> { socket, timer }

  const release = (name) => {
    const hold = holds.get(name);
    if (!hold) return;
    holds.delete(name);
    clearTimeout(hold.timer);
    hold.socket.destroy();
  };

  const releaseAfter = (name, ms) => {
    const hold = holds.get(name);
    if (!hold) return;
    clearTimeout(hold.timer);
    hold.timer = setTimeout(() => release(name), ms);
    hold.timer.unref?.();
  };

  /** Opens our own player on go2rtc for a stream. */
  function hold(name) {
    const where = target();
    if (!where) return;
    const api = new URL(where.apiUrl);
    const socket = connect(Number(api.port) || 80, api.hostname);
    const entry = { socket, timer: null };
    holds.set(name, entry);
    releaseAfter(name, holdMs);
    const watch = createFrameWatcher({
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
    socket.on('data', watch);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => { if (holds.get(name) === entry) { clearTimeout(entry.timer); holds.delete(name); } });
  }

  return Object.freeze({
    /** A browser player connected to a live stream. @param {string} name */
    viewerJoined(name) {
      viewers.set(name, (viewers.get(name) ?? 0) + 1);
      const parts = NAME_RE.exec(name)?.groups;
      if (parts?.type === MAIN) {
        [...holds.keys()].filter((held) => held.startsWith(`nvr_${parts.nvr}_`)).forEach(release);
      }
      if (holds.has(name)) releaseAfter(name, handoffMs);
    },

    /** A browser player of a live stream went away. @param {string} name */
    viewerLeft(name) {
      const left = Math.max(0, (viewers.get(name) ?? 0) - 1);
      if (left) { viewers.set(name, left); return; }
      viewers.delete(name);
      // Still held from before (the viewer left during the handoff): hold it the full time again.
      if (holds.has(name)) { releaseAfter(name, holdMs); return; }
      if (holdMs <= 0 || NAME_RE.exec(name)?.groups.type !== SUB || !canKeep(name)) return;
      hold(name);
    },

    /** Whether a stream is being held open right now. @param {string} name */
    isWarm: (name) => holds.has(name),

    /** Streams held open now. */
    status: () => [...holds.keys()].sort().map((stream) => Object.freeze({ stream })),

    stop() {
      [...holds.keys()].forEach(release);
      viewers.clear();
    },
  });
}
