// Auto Connect (active registration) listener: the NVR dials this server from behind
// CGNAT, registers with its device id, and we log in over that same socket. The resulting
// session is handed to the CpplusSession manager, keyed by the device's registration id, so
// the rest of the app can reach a remote recorder it could never dial directly.
//
// With live video on (NVR_APP_CPPLUS_VIDEO, a sub-link registry given), the recorder also dials
// here for each video it sends (a "sub-link", see sub-links.js). So each new connection is
// first left silent for up to FIRST_FRAME_WAIT_MS and classified by its first frame:
//  - a `b4` registration with header bytes 24..27 = 0, or nothing at all: the main
//    registration, handled as before (preamble, TLS, login);
//  - a `b4` with a non-zero ConnectID there: a sub-link, handed to the stream waiting for that
//    ConnectID. We never send the preamble on it: the stream's link binds it, over TLS by
//    default (sub-link-tls.js, E-V6) or in plaintext with NVR_APP_CPPLUS_SUBLINK_TLS=0.
//  - anything else, or a sub-link nobody waits for (unknown, late): closed.
// With live video off, every connection is a main registration, exactly as before.
//
// Anyone on the internet can dial this port, so (security review, 2026-12-21):
//  - handshakes are bounded: at most MAX_HANDSHAKES_PER_IP at once per address and MAX_HANDSHAKES
//    from unknown addresses together, MAX_CONNECTIONS overall, a few KB before TLS, a size cap per
//    frame and a HANDSHAKE_MS deadline from dial to login (session.js, frame-reader.js). Addresses a
//    recorder signed in from lately have their own, larger budget, so a crowd of slow dials from
//    elsewhere can't keep a known recorder from redialling or opening its video links;
//  - the recorder's TLS certificate is pinned on its first sign-in (record field `tlsPin`,
//    SHA-256 hex). A later dial with another certificate gets no login at all. To trust a
//    replaced or reset recorder, save it with "tlsPin": "" (PUT /api/nvrs/:id); it is pinned
//    again on its next sign-in;
//  - a new registration never evicts a session that still answers a keepAlive; one that
//    doesn't (the recorder redialled after a dead path) is replaced;
//  - warnings are written at most once a minute per address and kind, with ids shortened.
import net from 'node:net';
import { CpplusSession } from './session.js';
import { readFirstFrame, FIRST_FRAME_WAIT_MS } from './dial-in.js';
import { createLogLimiter, shortId } from './log-limit.js';
import { logger as defaultLogger } from '../logger.js';
import { logRemoteSession } from '../reachability.js';

const DEFAULT_PORT = 7000;
/** Open connections at most (main sessions, video sub-links and handshakes together). */
export const MAX_CONNECTIONS = 512;
/**
 * Handshakes (not yet signed in) at once from one address. Recorders behind one carrier NAT
 * share an address, and a recorder may redial while its stale first dial is still open.
 */
export const MAX_HANDSHAKES_PER_IP = 8;
/** Handshakes at once from all addresses no recorder signed in from lately. */
export const MAX_HANDSHAKES = 64;
/** Handshakes at once from an address a recorder signed in from (its redials and video links). */
export const MAX_HANDSHAKES_PER_KNOWN_IP = 32;
/** A recorder needs a few seconds from dial to login; this is the most it gets (unless given). */
export const HANDSHAKE_MS = 15_000;
/** How long an address stays "known" after a recorder signed in from it, and how many are kept. */
export const KNOWN_ADDRESS_MS = 7 * 24 * 3600_000;
const MAX_KNOWN_ADDRESSES = 1024;
/** How long an existing session gets to answer a keepAlive before a new registration replaces it. */
export const PROBE_MS = 5_000;

/** "::ffff:1.2.3.4" (IPv4 seen on a dual-stack socket) -> "1.2.3.4". @param {string|undefined} address */
export const plainAddress = (address) => String(address ?? 'an unknown address').replace(/^::ffff:/i, '');

/**
 * @param {{ port?: number, host?: string, store: { list: () => readonly object[],
 *     pinTls?: (id: string, fingerprint: string) => Promise<unknown> },
 *   sessions: ReturnType<typeof import('./manager.js').createCpplusManager>,
 *   subLinks?: ReturnType<typeof import('./sub-links.js').createSubLinkRegistry> | null,
 *   firstFrameWaitMs?: number, timeoutMs?: number, handshakeMs?: number, probeMs?: number,
 *   maxConnections?: number, maxHandshakesPerIp?: number, maxHandshakes?: number,
 *   maxHandshakesPerKnownIp?: number, now?: () => number, logger?: typeof defaultLogger }} deps
 *   handshakeMs: dial to login, at most HANDSHAKE_MS (and 3 step timeouts) unless given.
 *   subLinks: given only with live video on; then connections are classified (see above).
 *   store.pinTls: saves the recorder's certificate fingerprint on its first login (see below).
 */
export function createAutoConnectServer({
  port = DEFAULT_PORT, host = '0.0.0.0', store, sessions, subLinks = null,
  firstFrameWaitMs = FIRST_FRAME_WAIT_MS, timeoutMs, handshakeMs, probeMs = PROBE_MS,
  maxConnections = MAX_CONNECTIONS, maxHandshakesPerIp = MAX_HANDSHAKES_PER_IP, maxHandshakes = MAX_HANDSHAKES,
  maxHandshakesPerKnownIp = MAX_HANDSHAKES_PER_KNOWN_IP, now = Date.now, logger = defaultLogger,
}) {
  const handshakeLimitMs = handshakeMs ?? (timeoutMs ? Math.min(HANDSHAKE_MS, timeoutMs * 3) : HANDSHAKE_MS);
  const limited = createLogLimiter();
  /** A warning about a dialler, at most once a minute per address and kind. */
  const warnFrom = (ip, kind, message) => limited(`${kind}\u0000${ip}`, () => logger.warn(message));
  /** address -> handshakes in progress */
  const handshakes = new Map();
  /** Handshakes in progress from addresses that are not known (see MAX_HANDSHAKES). */
  let unknownHandshakes = 0;
  /** address -> when a recorder last signed in from it (oldest first) */
  const knownAddresses = new Map();

  const isKnown = (ip) => {
    const at = knownAddresses.get(ip);
    if (at === undefined) return false;
    if (now() - at <= KNOWN_ADDRESS_MS) return true;
    knownAddresses.delete(ip);
    return false;
  };
  const rememberAddress = (ip) => {
    knownAddresses.delete(ip); // re-insert: the Map stays ordered oldest first
    knownAddresses.set(ip, now());
    while (knownAddresses.size > MAX_KNOWN_ADDRESSES) knownAddresses.delete(knownAddresses.keys().next().value);
  };

  const findNvr = (registrationId) => store.list().find(
    // "auto": a recorder added "at another site" before we knew it was a CP Plus.
    (n) => (n.vendor === 'cpplus' || n.vendor === 'auto') && n.registrationId && n.registrationId === registrationId,
  );

  /**
   * Trust on first use: the first recorder to sign in under a Registration ID has its TLS
   * certificate pinned to the record; later dials with another certificate get no login at all.
   * @returns {boolean} whether the login may be sent
   */
  const certificateTrusted = (session, nvr, ip) => {
    if (!nvr.tlsPin) return true;
    if (session.peerFingerprint === nvr.tlsPin) return true;
    warnFrom(ip, 'pin', `Auto Connect from ${ip}: "${shortId(nvr.registrationId)}" presented a different TLS certificate `
      + `than the one pinned for ${nvr.name || nvr.id}; refused without signing in. If this recorder was replaced or reset, `
      + 'clear its pinned certificate (save the recorder with "tlsPin": "") and it is pinned again on its next sign-in.');
    return false;
  };

  const pinFirstUse = async (session, nvr) => {
    if (nvr.tlsPin || !session.peerFingerprint || typeof store.pinTls !== 'function') return;
    try {
      await store.pinTls(nvr.id, session.peerFingerprint);
      logger.info(`Auto Connect: pinned the TLS certificate of ${nvr.name || nvr.id} (first sign-in).`);
    } catch (err) {
      logger.warn(`Auto Connect: could not save the pinned certificate of ${nvr.name || nvr.id}: ${err.message}`);
    }
  };

  /** The main registration: preamble, TLS, certificate check, login, then the session goes to the manager. */
  const register = async (socket, from, ip, initial) => {
    const session = new CpplusSession({ timeoutMs, handshakeMs: handshakeLimitMs, logger });
    try {
      await session.open(socket, { awaitRegistration: true, initial });
      const registrationId = session.registrationId;
      const nvr = findNvr(registrationId);
      if (!nvr) {
        warnFrom(ip, 'unknown', `Auto Connect from ${from}: unknown device "${shortId(registrationId)}" (add a recorder with this Registration ID).`);
        session.close();
        return;
      }
      if (!certificateTrusted(session, nvr, ip)) { session.close(); return; }
      if (!(await sessions.makeRoom(registrationId, { probeMs }))) {
        warnFrom(ip, 'busy', `Auto Connect from ${from}: "${shortId(registrationId)}" is already connected and answering; the new connection was refused.`);
        session.close();
        return;
      }
      await session.login(nvr.username, nvr.password);
      session.startKeepAlive();
      if (!sessions.provide(registrationId, session)) {
        warnFrom(ip, 'busy', `Auto Connect from ${from}: "${shortId(registrationId)}" is already connected and answering; the new connection was refused.`);
        session.close();
        return;
      }
      rememberAddress(ip);
      logger.info(`Auto Connect: "${shortId(registrationId)}" from ${from} registered and logged in.`);
      logRemoteSession(session, nvr, ip, { logger });
      await pinFirstUse(session, nvr);
    } catch (err) {
      // A first dial that drops right after the preamble is normal (a stale retry); it redials.
      warnFrom(ip, 'failed', `Auto Connect from ${from} failed: ${err.message}`);
      session.close();
    }
  };

  /** A video sub-link: to the stream waiting for its ConnectID, or closed. */
  const handOver = (socket, from, ip, first, rest) => {
    const outcome = subLinks.offer({ registrationId: first.registrationId, connectId: first.connectId, socket });
    if (outcome !== 'taken') {
      warnFrom(ip, 'sub', `Auto Connect from ${from}: video connection ${shortId(first.connectId)} of "${shortId(first.registrationId)}" closed (${outcome === 'wrong-address' ? 'not from the recorder\'s address' : 'nothing waits for it'}).`);
      socket.destroy();
      return;
    }
    if (rest.length) socket.unshift(rest);
  };

  const classifyAndServe = async (socket, from, ip) => {
    if (!subLinks) { await register(socket, from, ip, Buffer.alloc(0)); return; }
    const { bytes, first } = await readFirstFrame(socket, firstFrameWaitMs);
    if (first.kind === 'main' || first.kind === 'silent') { await register(socket, from, ip, bytes); return; }
    if (first.kind === 'sub') {
      const frameEnd = 32 + bytes.readUInt32LE(4);
      handOver(socket, from, ip, first, bytes.subarray(frameEnd));
      return;
    }
    if (first.kind !== 'closed') warnFrom(ip, 'odd', `Auto Connect from ${from}: closed (${first.reason}).`);
    socket.destroy();
  };

  const onConnection = async (socket) => {
    const ip = plainAddress(socket.remoteAddress);
    const from = `${ip}:${socket.remotePort}`;
    socket.on('error', () => {}); // a reset before a reader attaches is not a crash
    const known = isKnown(ip);
    const inProgress = handshakes.get(ip) ?? 0;
    if (inProgress >= (known ? maxHandshakesPerKnownIp : maxHandshakesPerIp)) {
      warnFrom(ip, 'flood', `Auto Connect from ${ip}: too many connections at once; closed.`);
      socket.destroy();
      return;
    }
    if (!known && unknownHandshakes >= maxHandshakes) {
      warnFrom('*', 'busy', `Auto Connect: ${maxHandshakes} sign-ins from new addresses are already in progress; `
        + `a dial from ${ip} was closed (recorders that signed in before are still let through).`);
      socket.destroy();
      return;
    }
    handshakes.set(ip, inProgress + 1);
    if (!known) unknownHandshakes += 1;
    try {
      await classifyAndServe(socket, from, ip);
    } finally {
      if (!known) unknownHandshakes -= 1;
      const left = (handshakes.get(ip) ?? 1) - 1;
      if (left > 0) handshakes.set(ip, left); else handshakes.delete(ip);
    }
  };

  const server = net.createServer((socket) => {
    onConnection(socket).catch((err) => {
      logger.warn(`Auto Connect: a connection failed unexpectedly: ${err?.message ?? err}`);
      socket.destroy();
    });
  });
  server.maxConnections = maxConnections;
  server.on('error', (err) => logger.error(`Auto Connect listener error: ${err.message}`));

  return Object.freeze({
    /** @returns {Promise<void>} */
    start: () => new Promise((resolve) => server.listen(port, host, () => {
      logger.info(`Auto Connect listener on ${host}:${server.address().port} (recorders dial in here).`);
      resolve();
    })),
    /** The bound port (tests listen on port 0). @returns {number} */
    port: () => server.address()?.port ?? 0,
    stop: () => server.close(),
  });
}

export { DEFAULT_PORT };
