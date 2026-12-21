// Just enough of the WebSocket wire format (RFC 6455) to time a live stream through the /media
// proxy and to hold a stream open from the server: frame boundaries and types are read, payloads
// are skipped, never copied.
import { randomBytes } from 'node:crypto';

/** An upgrade answer longer than this has no end of header: it is given up on. */
const MAX_HEADER_BYTES = 16 * 1024;
const HEADER_END = Buffer.from('\r\n\r\n');

/**
 * Reads a server's byte stream after a WebSocket upgrade request: the HTTP answer first, then
 * every frame. Chunks may split anything anywhere.
 * @param {{ onStatus: (status: number) => void, onFrame: (opcode: number, length: number) => void }} handlers
 *   onStatus gets the HTTP status (0 when the answer was unreadable); onFrame is only called after a 101
 * @returns {(chunk: Buffer) => void}
 */
export function createFrameWatcher({ onStatus, onFrame }) {
  let head = Buffer.alloc(0);
  let state = 'header';
  let skip = 0; // payload bytes still to pass over

  const readHeader = (chunk) => {
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf(HEADER_END);
    if (end < 0) {
      if (head.length > MAX_HEADER_BYTES) { state = 'done'; onStatus(0); }
      return null;
    }
    const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head.subarray(0, end).toString('latin1'))?.[1] ?? 0);
    const rest = head.subarray(end + HEADER_END.length);
    head = Buffer.alloc(0);
    onStatus(status);
    state = status === 101 ? 'frames' : 'done';
    return state === 'frames' ? rest : null;
  };

  /** One frame header from the start of `buf`: { opcode, length, size } or null if incomplete. */
  const frameHeader = (buf) => {
    if (buf.length < 2) return null;
    const masked = (buf[1] & 0x80) !== 0;
    const len7 = buf[1] & 0x7f;
    let offset = 2;
    let length = len7;
    if (len7 === 126) {
      if (buf.length < 4) return null;
      length = buf.readUInt16BE(2);
      offset = 4;
    } else if (len7 === 127) {
      if (buf.length < 10) return null;
      length = Number(buf.readBigUInt64BE(2));
      offset = 10;
    }
    const size = offset + (masked ? 4 : 0);
    return buf.length < size ? null : { opcode: buf[0] & 0x0f, length, size };
  };

  const readFrames = (chunk) => {
    let buf = head.length ? Buffer.concat([head, chunk]) : chunk;
    head = Buffer.alloc(0);
    while (buf.length) {
      if (skip) {
        const n = Math.min(skip, buf.length);
        skip -= n;
        buf = buf.subarray(n);
        continue;
      }
      const frame = frameHeader(buf);
      if (!frame) { head = Buffer.from(buf); return; }
      onFrame(frame.opcode, frame.length);
      skip = frame.length;
      buf = buf.subarray(frame.size);
    }
  };

  return (chunk) => {
    if (state === 'done') return;
    const rest = state === 'header' ? readHeader(chunk) : chunk;
    if (rest?.length) readFrames(rest);
  };
}

/**
 * A server frame (unmasked), for tests and fakes.
 * @param {number} opcode @param {Buffer} payload @returns {Buffer}
 */
export function serverFrame(opcode, payload) {
  return Buffer.concat([lengthHeader(0x80 | opcode, payload.length, 0), payload]);
}

/**
 * A client text frame: clients must mask what they send.
 * @param {string} text @returns {Buffer}
 */
export function clientTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = randomBytes(4);
  const masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
  return Buffer.concat([lengthHeader(0x81, payload.length, 0x80), mask, masked]);
}

/** First byte, then the length in 7, 16 or 64 bits. */
function lengthHeader(first, length, maskBit) {
  if (length < 126) return Buffer.from([first, maskBit | length]);
  if (length < 65_536) {
    const b = Buffer.from([first, maskBit | 126, 0, 0]);
    b.writeUInt16BE(length, 2);
    return b;
  }
  const b = Buffer.alloc(10);
  b[0] = first;
  b[1] = maskBit | 127;
  b.writeBigUInt64BE(BigInt(length), 2);
  return b;
}
