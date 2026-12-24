// Reads a Hikvision recording (MPEG program stream) as it arrives and cuts it into groups of pictures,
// each starting at a keyframe, so it can be played from any of them and parts can be joined. The bytes
// themselves are not changed.
//
// A program stream is a row of packs: a pack header (00 00 01 BA) with the clock (SCR, 90 kHz), then
// packets (00 00 01 <id> <length>) whose payload is stepped over, never searched, so video bytes that
// happen to look like a header are not taken for one.

const PACK = 0xba;
const END = 0xb9;
const PACK_BYTES = 14;
export const CLOCK_HZ = 90_000;
const CLOCK_WRAP = 2 ** 33;
/** How much of a video packet is needed to see what kind of picture it starts. */
const LOOK_BYTES = 128;
const START = Buffer.from([0, 0, 1]);
const PACK_START = Buffer.from([0, 0, 1, PACK]);

const isVideo = (id) => id >= 0xe0 && id <= 0xef;

/** The pack header's clock in 90 kHz ticks. @param {Buffer} b @param {number} at */
export function packClock(b, at) {
  return ((b[at + 4] >> 3) & 7) * 2 ** 30 + ((b[at + 4] & 3) << 28) + (b[at + 5] << 20) + ((b[at + 6] >> 3) << 15)
    + ((b[at + 6] & 3) << 13) + (b[at + 7] << 5) + (b[at + 8] >> 3);
}

/**
 * Whether the start of a video packet's payload begins a keyframe: a parameter set or a key picture
 * comes first (H.264: SPS 7, PPS 8, IDR 5; H.265: VPS 32, SPS 33, PPS 34, key pictures 16-21).
 * @param {Buffer} payload @returns {boolean|null} null: no picture starts here
 */
export function startsKeyframe(payload) {
  for (let at = payload.indexOf(START); at >= 0 && at + 4 < payload.length; at = payload.indexOf(START, at + 3)) {
    const byte = payload[at + 3];
    const h265 = (byte >> 1) & 0x3f;
    // An H.265 header's second byte is 0x01 (layer 0, temporal id 1) for all that matter here.
    if (payload[at + 4] === 1 && (byte & 0x81) === 0) {
      if ((h265 >= 32 && h265 <= 34) || (h265 >= 16 && h265 <= 21)) return true;
      if (h265 <= 9) return false;
      continue; // a delimiter or a message: the next part tells
    }
    const h264 = byte & 0x1f;
    if (h264 === 7 || h264 === 8 || h264 === 5) return true;
    if (h264 === 1) return false;
  }
  return null;
}

/** Clock ticks from one group to another, the short way round the wrap (negative: it is earlier). */
export function ticksBetween(a, b) {
  const step = (b - a + CLOCK_WRAP) % CLOCK_WRAP;
  return step > CLOCK_WRAP / 2 ? step - CLOCK_WRAP : step;
}

/**
 * Cuts a program stream into groups of pictures as it arrives: each from the pack of a keyframe up to
 * the next one. What comes before the first keyframe is dropped.
 * @returns {{ feed: (chunk: Buffer) => { id: number, data: Buffer }[], rest: () => { id: number, data: Buffer }|null }}
 *   id: the group's clock (90 kHz ticks); rest: the last, unfinished group
 */
export function createPsSplitter() {
  let buffer = Buffer.alloc(0); // what is not settled yet: from the pack being read, or less
  let at = 0; // how far into `buffer` is understood; may point past its end (a payload still coming)
  let pieces = []; // the open group's bytes already settled
  let inSync = false;
  let group = null; // the open group's clock
  let pack = null; // { offset, clock, isDecided }: the pack being read

  /** Looks at the header at `at`. @returns {number} bytes to move on, 0 when more are needed, -1 when lost */
  function header() {
    const b = buffer;
    if (b.length - at < 6) return 0;
    if (b[at] !== 0 || b[at + 1] !== 0 || b[at + 2] !== 1) return -1;
    const id = b[at + 3];
    if (id === END) return 4;
    if (id === PACK) {
      if (b.length - at < PACK_BYTES) return 0;
      pack = { offset: at, clock: packClock(b, at), isDecided: false };
      return PACK_BYTES + (b[at + 13] & 7);
    }
    if (id < 0xbb) return -1;
    const length = b.readUInt16BE(at + 4);
    if (isVideo(id) && pack && !pack.isDecided) {
      const seen = 6 + Math.min(length, LOOK_BYTES);
      if (b.length - at < seen) return 0;
      const isKey = startsKeyframe(b.subarray(at + 9 + b[at + 8], at + seen));
      if (isKey !== null) pack.isDecided = true;
      if (isKey && (group === null || pack.clock !== group)) return { isKey: true, move: 6 + length };
    }
    return 6 + length;
  }

  /** The first `n` bytes of the buffer are settled: the open group's (or, before the first keyframe, nobody's). */
  function settle(n) {
    if (n <= 0) return;
    if (group !== null) pieces.push(buffer.subarray(0, n));
    buffer = buffer.subarray(n);
    at -= n;
    if (pack) pack.offset -= n;
  }

  return {
    feed(chunk) {
      const groups = [];
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      while (at < buffer.length) {
        if (!inSync) {
          const next = buffer.indexOf(PACK_START, at);
          if (next < 0) { at = Math.max(at, buffer.length - 3); break; }
          at = next;
          inSync = true;
        }
        const found = header();
        if (found === 0) break;
        if (found < 0) { inSync = false; at += 1; continue; }
        if (!found.isKey) { at += found; continue; }
        settle(pack.offset);
        if (group !== null) groups.push({ id: group, data: Buffer.concat(pieces) });
        pieces = [];
        group = pack.clock;
        at += found.move;
      }
      const end = Math.min(at, buffer.length);
      settle(pack && !pack.isDecided ? Math.min(pack.offset, end) : end);
      return groups;
    },
    rest: () => (group === null ? null : { id: group, data: Buffer.concat([...pieces, buffer]) }),
  };
}
