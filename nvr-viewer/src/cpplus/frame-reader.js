// Splits a CP Plus byte stream into [32-byte header + payload] frames without buffering without
// end: chunks are kept as a list and joined once per frame (never once per chunk), and a header
// that claims a payload bigger than `maxPayload` fails at once instead of waiting for it.
import { IsapiError } from '../isapi/client.js';
import { HEADER_SIZE } from './protocol.js';

/**
 * The biggest payload one frame of a logged-in session may carry. Session frames are JSON-RPC
 * replies, f4 text and login frames; on the real recorder they stay well under 64 KB. Video
 * (`bc` frames, 32 KB each) never travels on the session: it comes on separate media
 * connections (sub-links), which cpav.js reads with its own limit.
 */
export const MAX_SESSION_PAYLOAD = 1024 * 1024;

/** @typedef {{ header: Buffer, payload: Buffer }} Frame */

/** @param {number} length @returns {IsapiError} */
const tooLarge = (length) => new IsapiError('BAD_RESPONSE',
  `The recorder sent a message of ${length} bytes, far more than expected; the connection was closed.`);

/**
 * @param {{ maxPayload?: number }} [opts]
 * @returns {{ push: (chunk: Buffer) => Frame[], readonly buffered: number }}
 *   push throws an IsapiError BAD_RESPONSE for a frame over maxPayload
 */
export function createFrameReader({ maxPayload = MAX_SESSION_PAYLOAD } = {}) {
  let chunks = [];
  let size = 0;

  const flatten = () => {
    const whole = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
    chunks = [whole];
    return whole;
  };

  return {
    push(chunk) {
      if (chunk.length) { chunks.push(chunk); size += chunk.length; }
      const frames = [];
      while (size >= HEADER_SIZE) {
        const head = chunks[0].length >= HEADER_SIZE ? chunks[0] : flatten();
        const length = head.readUInt32LE(4);
        if (length > maxPayload) throw tooLarge(length);
        const need = HEADER_SIZE + length;
        if (size < need) break;
        const buf = flatten();
        frames.push({ header: buf.subarray(0, HEADER_SIZE), payload: buf.subarray(HEADER_SIZE, need) });
        const rest = buf.subarray(need);
        chunks = rest.length ? [rest] : [];
        size = rest.length;
      }
      return frames;
    },
    get buffered() { return size; },
  };
}
