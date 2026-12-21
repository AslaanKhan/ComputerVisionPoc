// What an incoming Auto Connect connection is, from the first frame the recorder sends on it.
// A CP Plus recorder dials our listener for two reasons (investigation/video-options.md §9):
//  - its main registration: a plaintext `b4` frame (type 7, payload = its Registration ID)
//    whose header bytes 24..27 are 0. Sent unprompted about 0.5 s after the dial if we stay
//    silent; then we send the preamble and run TLS + login as before.
//  - a video sub-link we asked for with RegSubLink: the same `b4` frame, but header bytes
//    24..27 carry the sub-link's ConnectID (uint32 LE) and byte 28 the channel. Sent within
//    about 0.1 s. The preamble must never be sent on it.
// Pure classification plus one small socket reader; no protocol replies are sent here.
import { HEADER_SIZE, parseRegistrationId } from './protocol.js';

export const REGISTRATION_CMD = 0xb4;
/** The registration frame's type byte (header[8]) as both dials send it. */
const REGISTRATION_TYPE = 7;
/** How long to wait for a recorder's first frame before treating the dial as a silent main registration. */
export const FIRST_FRAME_WAIT_MS = 1_000;
/** The registration frame is 95 bytes; anything far larger is not one. */
const MAX_FIRST_PAYLOAD = 1_024;

/**
 * @typedef {{ kind: 'main' } | { kind: 'sub', connectId: string, channel: number, registrationId: string }
 *   | { kind: 'incomplete' } | { kind: 'unknown', reason: string }} FirstFrame
 */

/**
 * Classifies the bytes a recorder sent first on a new connection.
 * @param {Buffer} bytes  everything received so far
 * @returns {FirstFrame}
 */
export function classifyFirstFrame(bytes) {
  if (bytes.length < HEADER_SIZE) return Object.freeze({ kind: 'incomplete' });
  if (bytes[0] !== REGISTRATION_CMD) {
    return Object.freeze({ kind: 'unknown', reason: `first frame is 0x${bytes[0].toString(16)}, not a registration` });
  }
  const length = bytes.readUInt32LE(4);
  if (length > MAX_FIRST_PAYLOAD) return Object.freeze({ kind: 'unknown', reason: 'registration frame too long' });
  if (bytes.length < HEADER_SIZE + length) return Object.freeze({ kind: 'incomplete' });
  const connectId = bytes.readUInt32LE(24);
  if (connectId === 0) return Object.freeze({ kind: 'main' });
  if (bytes[8] !== REGISTRATION_TYPE) return Object.freeze({ kind: 'unknown', reason: `sub-link frame type ${bytes[8]}` });
  const registrationId = parseRegistrationId(bytes.subarray(HEADER_SIZE, HEADER_SIZE + length));
  return Object.freeze({ kind: 'sub', connectId: String(connectId), channel: bytes[28], registrationId });
}

/**
 * Waits (silently) for a recorder's first frame on a new connection, up to `waitMs`.
 * Resolves with what arrived and how it classifies; `silent` when nothing came at all (an
 * older-style main registration that waits for our preamble). The socket is left paused with
 * no data listener, so the next reader gets every later byte.
 * @param {import('node:net').Socket} socket
 * @param {number} [waitMs]
 * @returns {Promise<{ bytes: Buffer, first: FirstFrame | { kind: 'silent' } | { kind: 'closed' } }>}
 */
export function readFirstFrame(socket, waitMs = FIRST_FRAME_WAIT_MS) {
  return new Promise((resolve) => {
    let bytes = Buffer.alloc(0);
    const done = (first) => {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('close', onClose);
      socket.removeListener('error', onClose);
      socket.pause();
      resolve(Object.freeze({ bytes, first }));
    };
    const onData = (chunk) => {
      bytes = Buffer.concat([bytes, chunk]);
      const first = classifyFirstFrame(bytes);
      if (first.kind !== 'incomplete') done(first);
    };
    const onClose = () => done(Object.freeze({ kind: 'closed' }));
    const timer = setTimeout(() => done(bytes.length
      ? Object.freeze({ kind: 'unknown', reason: `only ${bytes.length} bytes in ${waitMs} ms` })
      : Object.freeze({ kind: 'silent' })), waitMs);
    socket.on('data', onData);
    socket.once('close', onClose);
    socket.once('error', onClose);
  });
}
