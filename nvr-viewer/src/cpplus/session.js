// A stateful CP Plus private-protocol session over one socket: preamble + TLS + binary
// login + JSON-RPC, with a keepAlive loop. Used for both direct connections (we dial the
// NVR) and Auto Connect (the NVR dials our listener); in both cases we send the preamble.
// On Auto Connect the recorder's registration frame (`b4`) comes after our preamble's reply
// when we speak at once, or before the preamble when the listener first waits for it
// (investigation/video-plan.md §10.2): it is picked by its command byte, in either order.
import net from 'node:net';
import tls from 'node:tls';
import { EventEmitter } from 'node:events';
import { IsapiError } from '../isapi/client.js';
import { logger as defaultLogger } from '../logger.js';
import {
  HEADER_SIZE, PREAMBLE, isLoginOk, loginHash, loginRequest, parseRealm, parseRegistrationId,
  readFrames, realmRequest, rpcFrame, sessionFromLogin, stripAck,
} from './protocol.js';
import { F4_CMD, buildF4, parseF4 } from './f4.js';
import { createFrameReader } from './frame-reader.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const REGISTRATION_CMD = 0xb4;
const KEEPALIVE_MS = 25_000;
/**
 * Everything before TLS is tiny: an optional 6-byte ack, the 32-byte preamble reply and (Auto
 * Connect) the 95-byte registration. More than this is not a recorder.
 */
export const MAX_PRE_TLS_BYTES = 4 * 1024;
/** From open() to a successful login, unless given: a trickle of bytes can't hold it open longer. */
const HANDSHAKE_TIMEOUTS = 3;

/** The SHA-256 fingerprint of a TLS peer certificate as 64 lowercase hex digits ('' when none). */
export const fingerprintOf = (tlsSocket) => String(tlsSocket.getPeerCertificate?.()?.fingerprint256 ?? '')
  .replace(/:/g, '').toLowerCase();

/** A dropped socket as a plain-language error; the system code stays in brackets for the log. */
const connectionLost = (err) => new IsapiError('UNREACHABLE',
  `The connection to the recorder was lost${err?.code ? ` (${err.code})` : ''}. Check the network connection to it.`);

/** @typedef {{ header: Buffer, payload: Buffer }} Frame */

/**
 * One private-protocol session. Emits 'close' (with an optional Error) once ended.
 */
export class CpplusSession extends EventEmitter {
  #socket = null;
  #tls = null;
  #timeoutMs;
  #logger;
  #reader = createFrameReader();
  #preTls = Buffer.alloc(0);
  #handshakeMs;
  #handshakeTimer = null;
  #peerFingerprint = '';
  #lastHeardAt = 0;
  #secured = false;
  #session = 0;
  #nextId = 1;
  #pending = new Map(); // rpc id -> { resolve, reject }
  #pendingF4 = new Map(); // f4 TransactionID -> { resolve, reject }
  #nextTransaction = 1;
  #triesLeft = null;
  #binaryWaiter = null; // { resolve, reject } for the next login-phase frame
  #replyWaiters = new Map(); // reply command -> { resolve, reject } of the binary request waiting for it
  #replyChains = new Map(); // reply command -> the last queued binary request (one at a time)
  #lateReplies = new Map(); // reply command -> until when each request that gave up may still be answered (ms epoch)
  #keepTimer = null;
  #closed = false;
  #awaitRegistration = false;
  #registrationId = '';
  /** Frames the listener already read before the preamble (Auto Connect). */
  #earlyFrames = [];

  /**
   * @param {{ timeoutMs?: number, handshakeMs?: number, logger?: typeof defaultLogger }} [opts]
   *   timeoutMs: per step; handshakeMs: the whole way from open() to a successful login
   */
  constructor({ timeoutMs = DEFAULT_TIMEOUT_MS, handshakeMs, logger = defaultLogger } = {}) {
    super();
    this.#timeoutMs = timeoutMs;
    this.#handshakeMs = handshakeMs ?? timeoutMs * HANDSHAKE_TIMEOUTS;
    this.#logger = logger;
  }

  /** @returns {boolean} */
  get secured() { return this.#secured; }

  /** @returns {number|null} sign-in tries left before the recorder locks the user, from the last login reply. */
  get triesLeft() { return this.#triesLeft; }

  /** @returns {number} the recorder's id for this logged-in session (0 before login). */
  get sessionId() { return this.#session; }

  /** @returns {string} the Auto Connect device id, when opened with awaitRegistration. */
  get registrationId() { return this.#registrationId; }

  /** @returns {boolean} true once the session ended (closed, failed or dropped). */
  get closed() { return this.#closed; }

  /** @returns {string} SHA-256 of the recorder's TLS certificate, 64 hex digits ('' before TLS). */
  get peerFingerprint() { return this.#peerFingerprint; }

  /** @returns {number} when the recorder last sent a frame after TLS (ms epoch; 0 = never). */
  get lastHeardAt() { return this.#lastHeardAt; }

  /** @returns {string} the recorder's address as this socket sees it ('' before open). */
  get remoteAddress() { return String(this.#socket?.remoteAddress ?? '').replace(/^::ffff:/i, ''); }

  /**
   * Takes a connected TCP socket, sends the preamble, consumes the NVR's pre-TLS reply
   * (and, for Auto Connect, its registration frame), then completes the TLS 1.2 handshake.
   * Resolves when the secure channel is ready.
   * @param {import('node:net').Socket} socket
   * @param {{ awaitRegistration?: boolean, initial?: Buffer }} [opts]  awaitRegistration: true for
   *   the Auto Connect (NVR-dialed) path; initial: bytes the listener already read (its `b4`)
   * @returns {Promise<void>}
   */
  open(socket, { awaitRegistration = false, initial = Buffer.alloc(0) } = {}) {
    this.#socket = socket;
    this.#awaitRegistration = awaitRegistration;
    this.#earlyFrames = readFrames(initial).frames;
    socket.setKeepAlive(true, 30_000);                 // let TCP detect a truly dead peer
    socket.setTimeout(this.#timeoutMs);                // handshake idle timeout (cleared once secure)
    this.#handshakeTimer = setTimeout(() => this.#fail(new IsapiError('TIMEOUT',
      "The recorder didn't finish signing in in time.")), this.#handshakeMs);
    this.#handshakeTimer.unref?.();
    socket.on('timeout', () => { if (!this.#secured) this.#fail(new IsapiError('TIMEOUT', 'The recorder stopped responding.')); });
    socket.on('error', (err) => this.#fail(connectionLost(err)));
    socket.on('close', () => this.#end());
    return new Promise((resolve, reject) => {
      this.#onSecure = resolve;
      this.#onSecureFail = reject;
      socket.on('data', this.#onPreTls);
      socket.resume(); // the Auto Connect listener may have paused it while reading the first frame
      socket.write(PREAMBLE);
    });
  }

  #onPreTls = (chunk) => {
    this.#preTls = Buffer.concat([this.#preTls, chunk]); // bounded by MAX_PRE_TLS_BYTES below
    const { frames, rest } = readFrames(stripAck(this.#preTls));
    const claimsTooMuch = rest.length >= HEADER_SIZE && rest.readUInt32LE(4) > MAX_PRE_TLS_BYTES;
    if (this.#preTls.length > MAX_PRE_TLS_BYTES || claimsTooMuch) {
      this.#fail(new IsapiError('BAD_RESPONSE', "This doesn't look like a CP Plus recorder (unexpected data before the secure connection)."));
      return;
    }
    if (this.#awaitRegistration) {
      // The preamble's reply (`be`) and the registration (`b4`), in whichever order they came.
      const registration = [...this.#earlyFrames, ...frames].find((f) => f.header[0] === REGISTRATION_CMD);
      const reply = frames.find((f) => f.header[0] !== REGISTRATION_CMD);
      if (!registration || !reply) return;
      this.#registrationId = parseRegistrationId(registration.payload);
    } else if (!frames.length) {
      return;
    }
    this.#socket.removeListener('data', this.#onPreTls);
    this.#socket.pause();
    this.#startTls();
  };

  #startTls() {
    this.#tls = tls.connect({
      socket: this.#socket, rejectUnauthorized: false, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2',
    });
    this.#tls.setTimeout(this.#timeoutMs);
    this.#tls.on('timeout', () => { if (!this.#secured) this.#fail(new IsapiError('TIMEOUT', 'The recorder stopped responding.')); });
    this.#tls.on('error', (err) => this.#fail(connectionLost(err)));
    this.#tls.on('data', this.#onData);
    this.#tls.once('secureConnect', () => {
      this.#secured = true;
      this.#peerFingerprint = fingerprintOf(this.#tls);
      // Drop the handshake idle timeout: a logged-in session stays idle between keepAlives.
      this.#tls.setTimeout(0);
      this.#socket.setTimeout(0);
      this.#onSecure?.();
    });
  }

  #onData = (chunk) => {
    let frames;
    try {
      frames = this.#reader.push(chunk);
    } catch (err) {
      this.#fail(err);
      return;
    }
    if (frames.length) this.#lastHeardAt = Date.now();
    for (const frame of frames) this.#dispatch(frame);
  };

  /** @param {Frame} frame */
  #dispatch(frame) {
    if (this.#binaryWaiter) {
      const waiter = this.#binaryWaiter;
      this.#binaryWaiter = null;
      waiter.resolve(frame);
      return;
    }
    if (this.#takeReply(frame)) return;
    if (frame.header[0] === F4_CMD) {
      this.#dispatchF4(parseF4(frame.payload));
      return;
    }
    const text = frame.payload.toString('latin1').replace(/\0+$/, '').trim();
    if (!text.startsWith('{')) return;
    let message;
    try { message = JSON.parse(text); } catch { return; }
    // Pushed by the recorder (e.g. client.notifyDeviceInfo during a LAN search): replies to our
    // calls never carry a method, so anything that does is a notification, not an answer.
    if (typeof message.method === 'string') {
      this.emit('notify', message);
      return;
    }
    const waiter = this.#pending.get(message.id);
    if (waiter) {
      this.#pending.delete(message.id);
      waiter.resolve(message);
    }
  }

  /**
   * A binary reply (e.g. 0xb6, the month calendar) goes to the request waiting for its command.
   * Such replies carry no id, so an answer that arrives after its request gave up is dropped
   * rather than handed to the next request. @returns {boolean} true when the frame was taken
   */
  #takeReply(frame) {
    const cmd = frame.header[0];
    // A request that gave up is still owed its answer for one more timeout; after that it is
    // taken as never answered, so one lost answer can't swallow every later one.
    const owed = (this.#lateReplies.get(cmd) ?? []).filter((until) => until > Date.now());
    if (owed.length) {
      if (owed.length === 1) this.#lateReplies.delete(cmd); else this.#lateReplies.set(cmd, owed.slice(1));
      return true;
    }
    this.#lateReplies.delete(cmd);
    const waiter = this.#replyWaiters.get(cmd);
    if (!waiter) return false;
    this.#replyWaiters.delete(cmd);
    waiter.resolve(frame);
    return true;
  }

  /**
   * An f4 reply carries the TransactionID of its request; anything else is a notification.
   * A group of requests sent under one TransactionID (f4Group) is answered by ParameterName.
   */
  #dispatchF4(fields) {
    const id = Number(fields.TransactionID);
    const waiter = this.#pendingF4.get(id);
    if (!waiter || !String(fields.Method ?? '').endsWith('Response')) {
      this.emit('f4', fields);
      return;
    }
    if (waiter.byName) {
      const named = waiter.byName.get(fields.ParameterName);
      if (!named) { this.emit('f4', fields); return; }
      waiter.byName.delete(fields.ParameterName);
      if (!waiter.byName.size) this.#pendingF4.delete(id);
      named(fields);
      return;
    }
    this.#pendingF4.delete(id);
    waiter.resolve(fields);
  }

  /** Sends a login-phase binary frame and resolves with the next frame the NVR returns. */
  #sendBinary(frame) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#binaryWaiter = null;
        reject(new IsapiError('TIMEOUT', "The recorder didn't answer the sign-in. Check the network connection to it and try again."));
      }, this.#timeoutMs);
      this.#binaryWaiter = { resolve: (f) => { clearTimeout(timer); resolve(f); }, reject };
      this.#tls.write(frame);
    });
  }

  /**
   * Performs the realm/credential login.
   * @param {string} username @param {string} password
   * @returns {Promise<{ session: number }>}
   */
  async login(username, password) {
    const realmFrame = await this.#sendBinary(realmRequest());
    const realm = parseRealm(realmFrame.payload);
    if (!realm) throw new IsapiError('BAD_RESPONSE', "The recorder didn't start the sign-in. Check that this is a supported recorder.");
    const hash = loginHash(username, password, realm.realm, realm.random);
    const loginFrame = await this.#sendBinary(loginRequest(username, hash));
    this.#triesLeft = loginFrame.header[29];
    if (!isLoginOk(loginFrame.header)) {
      throw new IsapiError('AUTH_FAILED', "The recorder didn't accept this username or password. Check them before trying again: several wrong tries lock the user for about 30 minutes.");
    }
    this.#session = sessionFromLogin(loginFrame.header);
    clearTimeout(this.#handshakeTimer);
    this.#handshakeTimer = null;
    return { session: this.#session };
  }

  /**
   * One JSON-RPC call over the session.
   * @param {string} method @param {object|null} [params] @param {object} [extra]  extra top-level fields
   * @returns {Promise<any>} the parsed response message
   */
  rpc(method, params = null, extra = {}) {
    if (!this.#tls || this.#closed) return Promise.reject(new IsapiError('UNREACHABLE', 'Session is closed.'));
    const id = this.#nextId;
    this.#nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new IsapiError('TIMEOUT', 'The recorder took too long to answer. Try again in a moment.'));
      }, this.#timeoutMs);
      this.#pending.set(id, { resolve: (m) => { clearTimeout(timer); resolve(m); }, reject });
      this.#tls.write(rpcFrame(id, this.#session, { method, params, ...extra }));
    });
  }

  /**
   * One f4 text request over the session (live-view control, see f4.js); resolves with the
   * reply's fields. The TransactionID is set here.
   * @param {Record<string, string|number>} fields
   * @returns {Promise<Record<string, string>>}
   */
  f4(fields) {
    if (!this.#tls || this.#closed) return Promise.reject(new IsapiError('UNREACHABLE', 'Session is closed.'));
    const id = this.#nextTransaction;
    this.#nextTransaction += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingF4.delete(id);
        reject(new IsapiError('TIMEOUT', 'The recorder took too long to answer. Try again in a moment.'));
      }, this.#timeoutMs);
      this.#pendingF4.set(id, { resolve: (m) => { clearTimeout(timer); resolve(m); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.#tls.write(buildF4({ TransactionID: id, ...fields }));
    });
  }

  /**
   * Several f4 requests sent back to back under ONE TransactionID, the way the recorder's own
   * client starts a playback (PlayBack.Stop + PlayBack.General share it). Resolves with the
   * replies in request order, matched by ParameterName; a request with no answer in time
   * resolves as null (the recorder's client never waits for these answers either).
   * @param {Record<string, string|number>[]} list  each needs a distinct ParameterName
   * @returns {Promise<(Record<string, string>|null)[]>}
   */
  f4Group(list) {
    if (!this.#tls || this.#closed) return Promise.reject(new IsapiError('UNREACHABLE', 'Session is closed.'));
    const names = list.map((fields) => String(fields.ParameterName ?? ''));
    if (!names.length || new Set(names).size !== names.length || names.some((n) => !n)) {
      return Promise.reject(new TypeError('f4Group needs requests with distinct ParameterNames.'));
    }
    const id = this.#nextTransaction;
    this.#nextTransaction += 1;
    const byName = new Map();
    const replies = names.map((name) => new Promise((resolve) => byName.set(name, resolve)));
    const timer = setTimeout(() => {
      if (this.#pendingF4.get(id)?.byName !== byName) return;
      this.#pendingF4.delete(id);
      for (const resolve of byName.values()) resolve(null);
    }, this.#timeoutMs);
    timer.unref?.();
    this.#pendingF4.set(id, {
      byName,
      reject: () => { clearTimeout(timer); for (const resolve of byName.values()) resolve(null); },
    });
    this.#tls.write(Buffer.concat(list.map((fields) => buildF4({ TransactionID: id, ...fields }))));
    return Promise.all(replies).finally(() => clearTimeout(timer));
  }

  /**
   * Sends one f4 request without waiting for its answer, with the TransactionID the caller
   * gives (playback controls use 0, as the recorder's own client does). Its answer, if any,
   * arrives as an 'f4' notification.
   * @param {Record<string, string|number>} fields  must include TransactionID
   */
  f4Send(fields) {
    if (!this.#tls || this.#closed) throw new IsapiError('UNREACHABLE', 'Session is closed.');
    this.#tls.write(buildF4(fields));
  }

  /**
   * One binary request whose answer is a frame of command `replyCmd` with no id in it (the
   * month calendar: 0xa5 answered by 0xb6). Requests that wait for the same command go one at
   * a time, in order, so each answer meets its own request.
   * @param {Buffer} frame  a whole frame, header included
   * @param {number} replyCmd
   * @returns {Promise<Frame>}
   */
  binaryRequest(frame, replyCmd) {
    if (!this.#tls || this.#closed) return Promise.reject(new IsapiError('UNREACHABLE', 'Session is closed.'));
    const previous = this.#replyChains.get(replyCmd) ?? Promise.resolve();
    const run = previous.then(() => this.#sendForReply(frame, replyCmd));
    const settled = run.catch(() => {});
    this.#replyChains.set(replyCmd, settled);
    settled.then(() => { if (this.#replyChains.get(replyCmd) === settled) this.#replyChains.delete(replyCmd); });
    return run;
  }

  #sendForReply(frame, replyCmd) {
    if (!this.#tls || this.#closed) return Promise.reject(new IsapiError('UNREACHABLE', 'Session is closed.'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#replyWaiters.delete(replyCmd);
        this.#lateReplies.set(replyCmd, [...(this.#lateReplies.get(replyCmd) ?? []), Date.now() + this.#timeoutMs]);
        reject(new IsapiError('TIMEOUT', 'The recorder took too long to answer. Try again in a moment.'));
      }, this.#timeoutMs);
      timer.unref?.();
      this.#replyWaiters.set(replyCmd, {
        resolve: (f) => { clearTimeout(timer); resolve(f); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.#tls.write(frame);
    });
  }

  /** Starts the keepAlive loop that holds the session open. Safe to call once after login. */
  startKeepAlive() {
    if (this.#keepTimer) return;
    this.#keepTimer = setInterval(() => {
      this.rpc('global.keepAlive', { timeout: 300, active: false })
        .catch((err) => this.#logger.warn(`keepAlive failed: ${err.message}`));
    }, KEEPALIVE_MS);
    this.#keepTimer.unref?.();
  }

  /**
   * Whether the recorder still answers: one keepAlive, answered within `ms`.
   * @param {number} ms @returns {Promise<boolean>}
   */
  probe(ms) {
    if (this.#closed) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      timer.unref?.();
      this.rpc('global.keepAlive', { timeout: 300, active: false })
        .then(() => true, () => false)
        .then((answered) => { clearTimeout(timer); resolve(answered); });
    });
  }

  /** Closes the session and releases timers. Also after a failure: the sockets always go. */
  close() {
    this.#dropSockets();
    this.#end();
  }

  #dropSockets() {
    if (this.#keepTimer) { clearInterval(this.#keepTimer); this.#keepTimer = null; }
    this.#socket?.removeListener('data', this.#onPreTls);
    try { this.#tls?.end(); } catch { /* ignore */ }
    try { this.#tls?.destroy(); } catch { /* ignore */ }
    try { this.#socket?.destroy(); } catch { /* ignore */ }
  }

  #fail(err) {
    this.#onSecureFail?.(err);
    this.#onSecureFail = null;
    this.#onSecure = null;
    this.#dropSockets();
    this.#end(err);
  }

  #end(err) {
    this.#closed = true;
    clearTimeout(this.#handshakeTimer);
    this.#handshakeTimer = null;
    if (this.#keepTimer) { clearInterval(this.#keepTimer); this.#keepTimer = null; }
    const reason = err ?? new IsapiError('UNREACHABLE', 'Session closed.');
    for (const waiter of this.#pending.values()) waiter.reject(reason);
    this.#pending.clear();
    for (const waiter of this.#pendingF4.values()) waiter.reject(reason);
    this.#pendingF4.clear();
    for (const waiter of this.#replyWaiters.values()) waiter.reject(reason);
    this.#replyWaiters.clear();
    if (this.#binaryWaiter) { this.#binaryWaiter.reject(reason); this.#binaryWaiter = null; }
    if (!this.#emittedClose) {
      this.#emittedClose = true;
      this.emit('close', err);
    }
  }

  #onSecure = null;
  #onSecureFail = null;
  #emittedClose = false;
}

/**
 * Dials the NVR directly and opens a session (preamble + TLS).
 * @param {{ host: string, port: number, timeoutMs?: number, logger?: typeof defaultLogger }} opts
 * @returns {Promise<CpplusSession>}
 */
export async function connectDirect({ host, port, timeoutMs, logger }) {
  const session = new CpplusSession({ timeoutMs, logger });
  const socket = net.connect({ host, port });
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', () => reject(new IsapiError('UNREACHABLE',
      `Couldn't reach the recorder at ${host}. Check the address and that this computer is on the same network.`)));
  });
  await session.open(socket);
  return session;
}
