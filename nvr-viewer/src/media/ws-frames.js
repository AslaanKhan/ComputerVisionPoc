// Just enough of the WebSocket wire format (RFC 6455) to time a live stream through the /media
// proxy and to hold a stream open from the server: frame boundaries and types are read, payloads
// are skipped, never copied. The one exception is createOfferGuard, which reads the player's own
// short text requests to refuse WebRTC when live.lowLatency is off.
import { randomBytes } from 'node:crypto';
import { Transform } from 'node:stream';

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

/** A player's requests are short JSON (an SDP offer is a few KB): anything longer is not read, it is refused. */
const MAX_CLIENT_MESSAGE = 64 * 1024;
const OP_CONTINUATION = 0;
const OP_TEXT = 1;

/** One client frame header at the start of `buf`: { fin, opcode, length, size, mask } or null if incomplete. */
function clientFrameHeader(buf) {
  if (buf.length < 2) return null;
  const len7 = buf[1] & 0x7f;
  const offset = len7 === 126 ? 4 : len7 === 127 ? 10 : 2;
  const masked = (buf[1] & 0x80) !== 0;
  const size = offset + (masked ? 4 : 0);
  if (buf.length < size) return null;
  const length = len7 === 126 ? buf.readUInt16BE(2) : len7 === 127 ? Number(buf.readBigUInt64BE(2)) : len7;
  return { fin: (buf[0] & 0x80) !== 0, opcode: buf[0] & 0x0f, length, size, mask: masked ? buf.subarray(offset, size) : null };
}

/** Is a whole text message a WebRTC one? Keys are matched without case, as go2rtc's JSON reader does. */
function isWebrtcMessage(text) {
  let msg;
  try { msg = JSON.parse(text); } catch { return false; } // go2rtc ignores what it cannot read
  if (msg === null || typeof msg !== 'object') return false;
  return Object.entries(msg).some(([key, value]) => key.toLowerCase() === 'type'
    && typeof value === 'string' && value.toLowerCase().startsWith('webrtc'));
}

/**
 * The client-to-server side of a media WebSocket when live.lowLatency is off (spec §9.4 step 6): frames are
 * passed on unchanged once whole, and a text message asking for WebRTC ({"type":"webrtc/offer"…}) is not:
 * onOffer is called once and nothing more passes. A frame or message too long to be a player request is
 * treated the same way.
 * @param {{ onOffer: () => void }} handlers
 * @returns {Transform}
 */
export function createOfferGuard({ onOffer }) {
  let buf = Buffer.alloc(0);
  let refused = false;
  let text = null; // the text message being put together: { frames: Buffer[], parts: Buffer[], bytes }

  const refuse = () => { if (!refused) { refused = true; buf = Buffer.alloc(0); onOffer(); } };
  const unmask = (payload, mask) => (mask ? Buffer.from(payload.map((b, i) => b ^ mask[i % 4])) : Buffer.from(payload));

  /** One whole frame: the bytes to pass on now (none while a text message is still being put together). */
  function frame(head, bytes) {
    const inText = text !== null && head.opcode === OP_CONTINUATION;
    if (head.opcode !== OP_TEXT && !inText) return [bytes];
    if (head.opcode === OP_TEXT) text = { frames: [], parts: [], bytes: 0 };
    text.frames.push(bytes);
    text.parts.push(unmask(bytes.subarray(head.size), head.mask));
    text.bytes += head.length;
    if (text.bytes > MAX_CLIENT_MESSAGE) return refuse() ?? [];
    if (!head.fin) return [];
    const whole = text;
    text = null;
    return isWebrtcMessage(Buffer.concat(whole.parts).toString('utf8')) ? refuse() ?? [] : whole.frames;
  }

  return new Transform({
    transform(chunk, _encoding, done) {
      if (refused) return done();
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      for (let head = clientFrameHeader(buf); head && !refused; head = clientFrameHeader(buf)) {
        if (head.length > MAX_CLIENT_MESSAGE) { refuse(); break; }
        if (buf.length < head.size + head.length) break;
        const bytes = buf.subarray(0, head.size + head.length);
        buf = buf.subarray(head.size + head.length);
        for (const out of frame(head, bytes)) this.push(out);
      }
      return done();
    },
  });
}
