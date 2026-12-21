// CP Plus media framing: `bc` transport frames carrying "CPAV" packets (Dahua DHAV, rebranded).
// Pure parsing functions, no I/O, so they can be unit-tested and reused in the app later.
//
// Transport frame (media sub-connection, plaintext TCP):
//   32-byte header: [0]=0xbc, [4..7] payload length u32 LE, [8] channel?, [12..15] sequence.
//   Large CPAV packets are split across several bc frames (32768-byte payload pieces).
//
// CPAV / DHAV packet (same layout as ffmpeg libavformat/dhav.c):
//   [0..3]  "CPAV" (or "DHAV")
//   [4]     type: 0xfd I-frame, 0xfc P-frame, 0xf0 audio, 0xf1 aux
//   [5]     subtype, [6] channel, [7] frame sub-number
//   [8..11] frame number u32 LE
//   [12..15] total packet length u32 LE (header + ext + payload + 8-byte trailer)
//   [16..19] packed date/time, [20..21] ms timestamp u16 LE, [22] ext length, [23] checksum
//   [24..24+ext) extensions (0x80: w/8,h/8; 0x81: codec,fps; 0x82: w,h u16; 0x88: 8-byte ...)
//   payload (Annex-B elementary stream for video)
//   trailer: "cpav"/"dhav" + u32 LE total length

export const BC_HEADER_LEN = 32;
export const AV_HEADER_LEN = 24;
export const AV_TRAILER_LEN = 8;
const MAGICS = ["CPAV", "DHAV"];
const VIDEO_CODECS = { 0x01: "mpeg4", 0x02: "h264", 0x03: "mjpeg", 0x04: "h264", 0x08: "h264", 0x0c: "hevc" };

// Feed raw bytes of one direction of a media sub-connection; returns transport frames.
export function splitTransportFrames(buf) {
  const frames = [];
  let off = 0;
  while (buf.length - off >= BC_HEADER_LEN) {
    const len = buf.readUInt32LE(off + 4);
    if (buf.length - off < BC_HEADER_LEN + len) break;
    frames.push({ cmd: buf[off], header: buf.subarray(off, off + BC_HEADER_LEN), payload: buf.subarray(off + BC_HEADER_LEN, off + BC_HEADER_LEN + len) });
    off += BC_HEADER_LEN + len;
  }
  return { frames, rest: buf.subarray(off) };
}

function parseExtensions(ext) {
  const info = {};
  let i = 0;
  while (i < ext.length) {
    const tag = ext[i];
    if (tag === 0x80 && i + 4 <= ext.length) { info.width = ext[i + 2] * 8; info.height = ext[i + 3] * 8; i += 4; }
    else if (tag === 0x81 && i + 4 <= ext.length) { info.codec = VIDEO_CODECS[ext[i + 2]] || `0x${ext[i + 2].toString(16)}`; info.fps = ext[i + 3]; i += 4; }
    else if (tag === 0x82 && i + 8 <= ext.length) { info.width = ext.readUInt16LE(i + 4); info.height = ext.readUInt16LE(i + 6); i += 8; }
    else if (tag === 0x88) { i += 8; }
    else if (tag === 0x83 && i + 4 <= ext.length) { info.audioCodec = ext[i + 2]; info.audioRate = ext[i + 3]; i += 4; }
    else i += 4; // unknown tags are 4 bytes in the samples seen; good enough for logging
  }
  return info;
}

// Parse one AV packet at the start of `buf`. Returns null if incomplete; throws on bad magic.
export function parseAvPacket(buf) {
  if (buf.length < AV_HEADER_LEN) return null;
  const magic = buf.toString("latin1", 0, 4);
  if (!MAGICS.includes(magic)) throw new Error(`bad AV magic ${buf.subarray(0, 4).toString("hex")}`);
  const total = buf.readUInt32LE(12);
  if (buf.length < total) return null;
  const extLen = buf[22];
  const trailer = buf.toString("latin1", total - AV_TRAILER_LEN, total - 4);
  return {
    magic,
    type: buf[4],
    channel: buf[6],
    frameNo: buf.readUInt32LE(8),
    total,
    ms: buf.readUInt16LE(20),
    trailerOk: trailer.toLowerCase() === magic.toLowerCase() && buf.readUInt32LE(total - 4) === total,
    ext: parseExtensions(buf.subarray(AV_HEADER_LEN, AV_HEADER_LEN + extLen)),
    data: buf.subarray(AV_HEADER_LEN + extLen, total - AV_TRAILER_LEN),
  };
}

// Stateful demuxer: push bc payloads in order, get complete AV packets back.
export function createAvDemuxer() {
  let pending = Buffer.alloc(0);
  return {
    push(payload) {
      pending = pending.length ? Buffer.concat([pending, payload]) : Buffer.from(payload);
      const out = [];
      for (;;) {
        if (pending.length < 4) break;
        if (!MAGICS.includes(pending.toString("latin1", 0, 4))) {
          const next = findMagic(pending, 1);
          if (next < 0) { pending = pending.subarray(Math.max(0, pending.length - 3)); break; }
          pending = pending.subarray(next);
          continue;
        }
        const pkt = parseAvPacket(pending);
        if (!pkt) break;
        out.push(pkt);
        pending = pending.subarray(pkt.total);
      }
      return out;
    },
  };
}

function findMagic(buf, from) {
  let best = -1;
  for (const m of MAGICS) {
    const i = buf.indexOf(m, from, "latin1");
    if (i >= 0 && (best < 0 || i < best)) best = i;
  }
  return best;
}

// List Annex-B NAL units (start-code delimited) in a buffer.
export function annexBNalUnits(data) {
  const starts = [];
  for (let i = 0; i + 3 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && (data[i + 2] === 1 || (data[i + 2] === 0 && data[i + 3] === 1))) {
      const sc = data[i + 2] === 1 ? 3 : 4;
      starts.push({ at: i, body: i + sc });
      i += sc - 1;
    }
  }
  return starts.map((s, k) => data.subarray(s.body, k + 1 < starts.length ? starts[k + 1].at : data.length));
}

export const hevcNalType = (nal) => (nal[0] >> 1) & 0x3f;
export const h264NalType = (nal) => nal[0] & 0x1f;
