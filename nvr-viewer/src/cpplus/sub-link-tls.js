// Encrypted Auto Connect sub-links: the sequence Dahua's own SDK uses (emTLSCap), which the
// real CP Plus recorder accepted unchanged in E-V6 (investigation/video-options.md §10.1, §10.4):
//   1. recorder -> us  plaintext `b4` with the ConnectID (read by the listener, dial-in.js);
//   2. us -> recorder  plaintext f4 AckSubChannel ... Encrypt:1;
//   3. recorder -> us  exactly one plaintext f4 GetParameterNamesResponse FaultCode:OK, nothing after;
//   4. us              TLS 1.2 as the CLIENT on that socket, no preamble;
//   5. the certificate must be the main session's and the recorder's pinned one;
//   then media.js sends Monitor.General, and media and keepalives run inside the TLS.
// Any deviation fails the bind; media.js then releases the link (DeleteObject) and closes it.
import tls from 'node:tls';
import { ackSubChannel, buildF4, F4_CMD, isAckSubChannelReply, isOk, parseF4 } from './f4.js';
import { createFrameReader } from './frame-reader.js';
import { createLogLimiter, shortId } from './log-limit.js';
import { fingerprintOf } from './session.js';

/** How long the recorder gets to answer the plaintext AckSubChannel (it took 0.11 s in E-V6). */
export const ACK_WAIT_MS = 5_000;
/** How long the TLS handshake may take (0.22 s in E-V6). */
export const TLS_WAIT_MS = 5_000;
/** The AckSubChannel answer is about 150 bytes; anything far larger is not one. */
const MAX_ACK_PAYLOAD = 4 * 1024;
const TLS_HANDSHAKE_RECORD = 0x16;
/** Refusals are logged at most once a minute per recorder (log-limit.js), across streams. */
const sharedLimiter = createLogLimiter();

/** @typedef {import('node:stream').Duplex} Duplex */

const deadline = (ms, what) => {
  let timer;
  const promise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No answer from the recorder (${what}).`)), ms);
    timer.unref?.();
  });
  return { promise, cancel: () => clearTimeout(timer) };
};

/**
 * Reads the recorder's plaintext answer to the AckSubChannel: exactly one f4 frame and not a
 * byte more. Leaves the socket paused with no data listener (TLS takes it over next).
 * @param {Duplex} socket @param {number} waitMs @returns {Promise<Record<string, string>>}
 */
function readAckReply(socket, waitMs) {
  const reader = createFrameReader({ maxPayload: MAX_ACK_PAYLOAD });
  const timeout = deadline(waitMs, 'encrypted video connection');
  let cleanup = () => {};
  const answer = new Promise((resolve, reject) => {
    let first = true;
    const onData = (chunk) => {
      try {
        if (first && chunk[0] === TLS_HANDSHAKE_RECORD) throw new Error("The recorder's video connection did not send the expected answer.");
        first = false;
        const frames = reader.push(chunk);
        if (!frames.length) return;
        if (frames.length > 1 || reader.buffered) throw new Error('The recorder sent more than one answer before encrypting the video connection.');
        if (frames[0].header[0] !== F4_CMD) throw new Error("The recorder's video connection did not send the expected answer.");
        resolve(parseF4(frames[0].payload));
      } catch (err) {
        reject(err);
      }
    };
    const onClose = () => reject(new Error('The recorder closed the video connection before encrypting it.'));
    socket.on('data', onData);
    socket.once('close', onClose);
    socket.once('error', onClose);
    cleanup = () => {
      socket.removeListener('data', onData);
      socket.removeListener('close', onClose);
      socket.removeListener('error', onClose);
      socket.pause();
    };
    socket.resume();
  });
  return Promise.race([answer, timeout.promise]).finally(() => { timeout.cancel(); cleanup(); });
}

/** Starts TLS 1.2 as the client on `socket` (no preamble) and waits for the handshake. */
async function startClientTls(socket, waitMs) {
  const secure = tls.connect({ socket, rejectUnauthorized: false, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' });
  const timeout = deadline(waitMs, 'video connection TLS');
  let onError = () => {};
  try {
    await Promise.race([
      new Promise((resolve, reject) => {
        onError = (err) => reject(new Error(`The video connection's TLS failed (${err.code ?? err.message}).`));
        secure.once('secureConnect', resolve);
        secure.once('error', onError);
      }),
      timeout.promise,
    ]);
    return secure;
  } catch (err) {
    secure.on('error', () => {}); // late errors of a socket we give up on
    secure.destroy();
    throw err;
  } finally {
    timeout.cancel();
    secure.removeListener('error', onError);
  }
}

/**
 * The `bind` step of an encrypted Auto Connect media link (see media.js MediaLink).
 * @param {{ pinned: () => string|Promise<string>, registrationId: string, logger: { warn: (m: string) => void },
 *   ackWaitMs?: number, tlsWaitMs?: number, limiter?: ReturnType<typeof createLogLimiter> }} opts
 *   pinned: the recorder's stored certificate pin (record field tlsPin), read when the link binds
 * @returns {(args: { session: import('./session.js').CpplusSession, connectionId: string, socket: Duplex })
 *   => Promise<tls.TLSSocket>} the TLS socket the media runs on
 */
export function encryptedBind({
  pinned, registrationId, logger, ackWaitMs = ACK_WAIT_MS, tlsWaitMs = TLS_WAIT_MS, limiter = sharedLimiter,
}) {
  const refuse = (why) => {
    limiter(`sub-link-cert\u0000${registrationId}`, () => logger.warn(
      `CP Plus video: the encrypted video connection of "${shortId(registrationId)}" was refused: ${why}. `
      + 'If this recorder was replaced or reset, use "Forget certificate" on its page and approve the new one.',
    ));
    return new Error("The recorder's video connection presented an unexpected certificate; it was refused.");
  };

  return async ({ session, connectionId, socket }) => {
    socket.write(buildF4(ackSubChannel({ sessionId: session.sessionId, connectionId, encrypt: true })));
    const reply = await readAckReply(socket, ackWaitMs);
    const sameLink = reply.ConnectionID === undefined || reply.ConnectionID === String(connectionId);
    if (!isAckSubChannelReply(reply) || !isOk(reply) || !sameLink) {
      throw new Error(`The recorder refused the encrypted video connection (${reply.FaultCode ?? 'no code'}).`);
    }
    const secure = await startClientTls(socket, tlsWaitMs);
    const seen = fingerprintOf(secure);
    const pin = String((await pinned()) ?? '');
    let problem = '';
    if (!pin) problem = 'no certificate is pinned for this recorder yet';
    else if (!seen || seen !== session.peerFingerprint) problem = 'its certificate differs from the signed-in session\'s';
    else if (seen !== pin) problem = 'its certificate differs from the pinned one';
    if (problem) {
      secure.on('error', () => {});
      secure.destroy();
      throw refuse(problem);
    }
    return secure;
  };
}
