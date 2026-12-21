// Live video from a CP Plus recorder over its private protocol (no RTSP). The video does not
// travel on the logged-in session: the session asks for a connection id, a second TCP
// connection binds itself to the session with that id, and the recorder then streams the
// channel on that second connection. See investigation/video-plan.md §1.3.
//
// Where the second connection comes from is up to a "media link": in direct mode (recorder on
// this network, passiveLink) we ask for a connection id and dial it; for Auto Connect (phase
// P2, sub-links.js) we ask for a sub-link and the recorder dials it to our listener. From the
// AckSubChannel on, everything is the same, except that an Auto Connect link may encrypt its
// sub-link (sub-link-tls.js): then the link binds it itself (plaintext Encrypt:1 ack, TLS as the
// client, certificate check) and the video runs on the TLS socket; Monitor.General is sent only
// once that TLS is up.
import net from 'node:net';
import tls from 'node:tls';
import { EventEmitter } from 'node:events';
import { PREAMBLE, preTlsConsumed } from './protocol.js';
import {
  ackSubChannel, addPassiveConnection, buildF4, deleteConnection, isAckSubChannelReply, isOk, keepaliveFrame, monitor,
} from './f4.js';
import { createSubChannelParser } from './cpav.js';
import { logger as defaultLogger } from '../logger.js';

const STEP_TIMEOUT_MS = 8_000;
/** How long a stop waits for the recorder's answer before the media connection is closed anyway. */
const STOP_WAIT_MS = 3_000;
/** Both the recorder and KVMS send a keepalive about every 10 s. */
export const KEEPALIVE_MS = 10_000;
/** A live channel sends many frames a second; this long without a byte means it stopped. */
export const SILENCE_MS = 20_000;

/** @typedef {import('node:stream').Duplex} Duplex */
/** @typedef {() => Promise<Duplex>} SubChannelProvider  a fresh, connected media socket */
/**
 * @typedef {{ open: (session: import('./session.js').CpplusSession) => Promise<{ connectionId: string, socket: Duplex }>,
 *   release: ((session: import('./session.js').CpplusSession, connectionId: string) => Promise<unknown>) | null,
 *   bind?: (args: { session: import('./session.js').CpplusSession, connectionId: string, socket: Duplex }) => Promise<Duplex> }} MediaLink
 *   open: a connection id and its connected media socket; release: sent after the video is stopped (or null);
 *   bind: binds the media socket itself and returns the socket the video runs on (encrypted
 *   sub-links); without it the plaintext AckSubChannel Encrypt:0 is sent here
 */

const withTimeout = (promise, ms, what) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`No answer from the recorder (${what}).`)), ms);
  promise.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
});

/** Sends the plaintext preamble and completes TLS 1.2, as the main session does. */
async function secureChannel(socket, timeoutMs) {
  await withTimeout(new Promise((resolve, reject) => {
    let pre = Buffer.alloc(0);
    const onData = (chunk) => {
      pre = Buffer.concat([pre, chunk]);
      if (!preTlsConsumed(pre)) return;
      socket.removeListener('data', onData);
      socket.removeListener('error', reject);
      socket.pause();
      resolve();
    };
    socket.on('data', onData);
    socket.once('error', reject);
    socket.write(PREAMBLE);
  }), timeoutMs, 'media connection preamble');
  const secure = tls.connect({ socket, rejectUnauthorized: false, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' });
  await withTimeout(new Promise((resolve, reject) => {
    secure.once('secureConnect', resolve);
    secure.once('error', reject);
  }), timeoutMs, 'media connection TLS');
  return secure;
}

/**
 * Live-view control on one session runs one step at a time, in order (start or stop), as the
 * recorder's own client does it; the recorder is a small device and is never asked to set up
 * or tear down several streams at once.
 */
const controlQueues = new WeakMap();
function serially(session, task) {
  const run = (controlQueues.get(session) ?? Promise.resolve()).then(task);
  controlQueues.set(session, run.catch(() => {}));
  return run;
}

/**
 * Direct mode: dials the recorder's SDK port for each media connection. By default it is
 * plaintext, as KVMS Pro does it on a local network (the path the recorder's firmware is used
 * to). With `secure` it runs inside the preamble + TLS like the main session: proven to work,
 * but not yet proven stable under load, so it is kept for Auto Connect over the internet (P5).
 * @param {{ host: string, port: number, secure?: boolean, timeoutMs?: number }} opts
 * @returns {SubChannelProvider}
 */
export function directSubChannel({ host, port, secure = false, timeoutMs = STEP_TIMEOUT_MS }) {
  return async () => {
    const socket = net.connect({ host, port });
    try {
      await withTimeout(new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      }), timeoutMs, 'media connection');
      return secure ? await secureChannel(socket, timeoutMs) : socket;
    } catch (err) {
      socket.destroy();
      throw err;
    }
  };
}

/**
 * Direct mode's media link: AddObject ControlConnection.Passive, then a media connection from
 * `subChannel`. Live video releases nothing afterwards (as KVMS Pro does it); recorded video
 * (`release: true`) gives the connection back with DeleteObject after PlayBack.Stop, as KVMS
 * did after every playback and download in the capture of 21 Dec 2026.
 * @param {SubChannelProvider} subChannel @param {{ release?: boolean }} [opts]
 * @returns {MediaLink}
 */
export const passiveLink = (subChannel, { release = false } = {}) => Object.freeze({
  async open(session) {
    const add = await session.f4(addPassiveConnection());
    if (!isOk(add) || !add.ConnectionID) throw new Error(`The recorder refused a media connection (${add.FaultCode ?? 'no code'}).`);
    return Object.freeze({ connectionId: add.ConnectionID, socket: await subChannel() });
  },
  release: release ? (session, connectionId) => session.f4(deleteConnection(connectionId)) : null,
});

/**
 * What a media stream asks the recorder to start and stop, on the main session. Live video
 * (default) uses Monitor.General; recorded video (playback.js) its PlayBack.* requests.
 * @typedef {{ start: (session: import('./session.js').CpplusSession, request: StreamRequest) => Promise<void>,
 *   stop: (session: import('./session.js').CpplusSession, request: StreamRequest) => Promise<unknown>,
 *   mediaCmd?: number }} StreamControl
 * @typedef {{ channel: number, stream: number, connectionId: string }} StreamRequest
 */

/** @type {StreamControl} */
export const liveControl = Object.freeze({
  async start(session, request) {
    const started = await session.f4(monitor({ ...request, start: true }));
    if (!isOk(started)) throw new Error(`The recorder did not start channel ${request.channel + 1} (${started.FaultCode ?? 'no code'}).`);
  },
  stop: (session, request) => session.f4(monitor({ ...request, start: false })),
});

/**
 * One running live stream. Emits 'packet' (an AvPacket from cpav.js) and, once, 'close'
 * (with an Error when it ended by itself).
 */
class LiveStream extends EventEmitter {
  #session; #socket; #sockets = []; #request; #release; #control; #timer = null; #closed = false; #started = false; #sessionGone = false; #logger;
  #settle = () => {};

  constructor(session, socket, request, release, logger, control = liveControl) {
    super();
    this.#session = session;
    this.#request = request;
    this.#release = release;
    this.#control = control;
    this.#logger = logger;
    /** Resolves once the stream is fully over: stopped on the recorder and its connection closed. */
    this.finished = new Promise((resolve) => { this.#settle = resolve; });
    this.attach(socket);
  }

  /**
   * Makes `socket` the one the video runs on (the media connection, or its TLS once bound);
   * its error or close ends the stream, and every attached socket is closed at the end.
   * @param {Duplex} socket
   */
  attach(socket) {
    this.#socket = socket;
    this.#sockets.push(socket);
    socket.on('error', (e) => this.end(new Error(`Media connection error: ${e.code ?? e.message}`)));
    socket.on('close', () => this.end(new Error('The recorder closed the media connection.')));
  }

  #destroySockets() { this.#sockets.forEach((s) => s.destroy()); }

  get closed() { return this.#closed; }

  /** The main session this stream is controlled on. */
  get session() { return this.#session; }

  /** { channel (0-based), stream, connectionId } of this stream. */
  get request() { return this.#request; }

  /** Marks the stream as started and arms keepalives and the silence watchdog. */
  armed(keepaliveMs, silenceMs) {
    this.#started = true;
    this.#timer = setInterval(() => { if (!this.#socket.destroyed) this.#socket.write(keepaliveFrame()); }, keepaliveMs);
    this.#timer.unref?.();
    this.#socket.setTimeout?.(silenceMs);
    this.#socket.on('timeout', () => this.end(new Error('The recorder stopped sending video.')));
  }

  /** Stops the video on the recorder (best effort) and closes the media connection. */
  stop() { this.end(); }

  /**
   * Ends the stream at once for its readers. A started stream is first stopped on the recorder
   * (in turn with other control steps), then its link released (Auto Connect: DeleteObject),
   * and its media connection closed only after the recorder answered, or STOP_WAIT_MS passed
   * per step: the order the recorder's own client uses.
   * @param {Error} [err]
   */
  end(err) {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#timer);
    this.#session.removeListener('close', this.#onSessionClose);
    // A media connection that dropped still has its video running and its link held on the
    // recorder: those are undone on the main session, which is all the steps use.
    const steps = this.#sessionGone || this.#session.closed ? [] : this.#closingSteps();
    if (steps.length) {
      serially(this.#session, async () => {
        for (const [what, step] of steps) {
          await withTimeout(step(), STOP_WAIT_MS, what)
            .catch((e) => this.#logger.warn(`CP Plus video: ${what} for camera ${this.#request.channel + 1} failed: ${e.message}`));
        }
      }).finally(() => { this.#destroySockets(); this.#settle(); });
    } else {
      this.#destroySockets();
      this.#settle();
    }
    this.emit('close', err);
  }

  /** What to tell the recorder on the way out: stop the video (if started), release the link. */
  #closingSteps() {
    const steps = [];
    if (this.#started) steps.push(['stop', () => this.#control.stop(this.#session, this.#request)]);
    if (this.#release) steps.push(['release', () => this.#release(this.#session, this.#request.connectionId)]);
    return steps;
  }

  #onSessionClose = () => {
    this.#sessionGone = true; // nothing to tell the recorder: the stream ends with the session
    this.end(new Error('The recorder session closed.'));
  };

  watch() {
    this.#session.once('close', this.#onSessionClose);
  }
}

/**
 * Starts one channel's live video.
 * @param {{ session: import('./session.js').CpplusSession, channel: number, stream: number,
 *   subChannel?: SubChannelProvider, link?: MediaLink, timeoutMs?: number, keepaliveMs?: number,
 *   silenceMs?: number, logger?: typeof defaultLogger }} opts  channel 0-based; stream 0 = main,
 *   1 = sub; `link` (Auto Connect) or `subChannel` (direct mode, wrapped in passiveLink)
 * @returns {Promise<LiveStream>}
 */
export function openLiveStream({
  session, channel, stream, subChannel, link = subChannel ? passiveLink(subChannel) : null,
  timeoutMs = STEP_TIMEOUT_MS, keepaliveMs = KEEPALIVE_MS, silenceMs = SILENCE_MS, logger = defaultLogger,
  control = liveControl,
}) {
  if (!link) return Promise.reject(new TypeError('openLiveStream needs a media link or sub-channel.'));
  return serially(session, () => startStream({
    session, channel, stream, link, timeoutMs, keepaliveMs, silenceMs, logger, control,
  }));
}

/**
 * Feeds a media socket's bytes to the CPAV parser; lost framing ends the stream. Recorded video
 * (control.mediaCmd 0xbb) ends cleanly at the recorder's end-of-range mark.
 */
function readMedia(live, socket, onAck = () => {}, control = liveControl) {
  const parser = createSubChannelParser({
    onF4: (fields) => { if (isAckSubChannelReply(fields)) onAck(fields); },
    onPacket: (packet) => { if (!live.closed) live.emit('packet', packet); },
    mediaCmd: control.mediaCmd,
    onEndOfData: () => { live.emit('endOfData'); live.end(); },
  });
  socket.on('data', (chunk) => {
    try { parser.push(chunk); } catch (err) { live.end(err); }
  });
  socket.resume?.();
}

/** Plaintext bind (direct mode, and Auto Connect with NVR_APP_CPPLUS_SUBLINK_TLS=0): AckSubChannel Encrypt:0. */
function bindPlain(live, socket, { session, connectionId, timeoutMs, control }) {
  let onAck = () => {};
  readMedia(live, socket, (reply) => onAck(reply), control);
  // A media connection that dies meanwhile fails at once.
  return withTimeout(new Promise((resolve, reject) => {
    onAck = (reply) => (isOk(reply) ? resolve() : reject(new Error(`The recorder refused the media connection (${reply.FaultCode ?? 'no code'}).`)));
    live.once('close', (err) => reject(err ?? new Error('Media connection closed.')));
    socket.write(buildF4(ackSubChannel({ sessionId: session.sessionId, connectionId })));
  }), timeoutMs, 'media connection bind');
}

/** The link's own bind (encrypted sub-link): the video then runs on the socket it returns. */
async function bindByLink(live, socket, { session, connectionId, bind, control }) {
  const closed = new Promise((_, reject) => live.once('close', (err) => reject(err ?? new Error('Media connection closed.'))));
  closed.catch(() => {});
  const media = await Promise.race([bind({ session, connectionId, socket }), closed]);
  if (live.closed) { media.destroy(); throw new Error('Media connection closed.'); }
  live.attach(media);
  readMedia(live, media, () => {}, control);
}

/** The start steps of openLiveStream (run in turn with other control steps on the session). */
async function startStream({ session, channel, stream, link, timeoutMs, keepaliveMs, silenceMs, logger, control }) {
  const { connectionId, socket } = await link.open(session);
  const request = Object.freeze({ channel, stream, connectionId });
  const live = new LiveStream(session, socket, request, link.release, logger, control);
  live.watch();
  try {
    if (link.bind) await bindByLink(live, socket, { session, connectionId, bind: link.bind, control });
    else await bindPlain(live, socket, { session, connectionId, timeoutMs, control });
    await control.start(session, request);
    if (live.closed) throw new Error('Media connection closed.');
  } catch (err) {
    live.end(err);
    throw err;
  }
  live.armed(keepaliveMs, silenceMs);
  return live;
}
