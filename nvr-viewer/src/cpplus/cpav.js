// CP Plus media framing on a live-view media connection: 0xbc transport frames carrying
// "CPAV" packets (Dahua DHAV with the magic renamed; same layout as ffmpeg libavformat/dhav.c).
// Pure parsing, no I/O. Ported from investigation/cpav.mjs; see investigation/video-plan.md §1.4.
//
// Transport frame: 32-byte header ([0]=0xbc, [4..7] payload length u32 LE), then payload.
// Big CPAV packets are cut into 32 KB transport pieces, and one piece may end mid-packet.
//
// CPAV packet:
//   [0..3] "CPAV"/"DHAV"  [4] type (0xfd I, 0xfc P, 0xf0 audio, 0xf1 aux)  [6] channel
//   [8..11] frame number  [12..15] total length (header + ext + data + 8-byte trailer)
//   [16..19] packed date/time  [20..21] ms timestamp  [22] ext length
//   [24..24+ext) extensions (0x80 w/8,h/8; 0x81 codec,fps; 0x82 w,h; 0x88 8 bytes)
//   data (Annex-B video)  trailer: "cpav"/"dhav" + u32 LE total length
import { createFrameReader } from './frame-reader.js';
import { F4_CMD, parseF4 } from './f4.js';

export const MEDIA_CMD = 0xbc;
export const AV_HEADER_LEN = 24;
export const AV_TRAILER_LEN = 8;
export const TYPE_I_FRAME = 0xfd;
export const TYPE_P_FRAME = 0xfc;
/** Sound, in the same stream as the video (only when the channel's Encode.AudioEnable is on). */
export const TYPE_AUDIO = 0xf0;
/** No single video frame comes close to this; a bigger length means we lost the framing. */
export const MAX_AV_PACKET_BYTES = 8 * 1024 * 1024;
/** Transport pieces are 32 KB; anything far bigger is a desynchronised stream. */
export const MAX_TRANSPORT_PAYLOAD = 1024 * 1024;

const MAGICS = Object.freeze(['CPAV', 'DHAV']);
const VIDEO_CODECS = Object.freeze({ 0x01: 'mpeg4', 0x02: 'h264', 0x03: 'mjpeg', 0x04: 'h264', 0x08: 'h264', 0x0c: 'hevc' });
/** Sound codec numbers, as ffmpeg's dhav demuxer maps them (libavformat/dhav.c). */
const AUDIO_CODECS = Object.freeze({
  0x07: 'pcm8', 0x0a: 'g711u', 0x0c: 'pcm16', 0x0d: 'adpcm', 0x0e: 'g711a', 0x10: 'pcm16',
  0x16: 'g711u', 0x1a: 'aac', 0x1f: 'mp2', 0x21: 'mp3',
});

/** A sound codec number in words ("g711a"), or its hex number when unknown. @param {number} n */
export const describeAudioCodec = (n) => AUDIO_CODECS[n] ?? `0x${n.toString(16)}`;

/**
 * @param {Buffer} ext
 * @returns {{ width?: number, height?: number, codec?: string, fps?: number, audioCodec?: string }}
 */
function parseExtensions(ext) {
  const info = {};
  let i = 0;
  while (i + 4 <= ext.length) {
    const tag = ext[i];
    if (tag === 0x80) { info.width = ext[i + 2] * 8; info.height = ext[i + 3] * 8; i += 4; }
    else if (tag === 0x81) { info.codec = VIDEO_CODECS[ext[i + 2]] ?? `0x${ext[i + 2].toString(16)}`; info.fps = ext[i + 3]; i += 4; }
    else if (tag === 0x82 && i + 8 <= ext.length) { info.width = ext.readUInt16LE(i + 4); info.height = ext.readUInt16LE(i + 6); i += 8; }
    else if (tag === 0x83) { info.audioCodec = describeAudioCodec(ext[i + 2]); i += 4; }
    else if (tag === 0x8c && i + 8 <= ext.length) { info.audioCodec = describeAudioCodec(ext[i + 3]); i += 8; }
    else if (tag === 0x88) i += 8;
    else i += 4; // other tags seen so far are 4 bytes
  }
  return info;
}

const hasMagicAt = (buf, at) => buf.length - at >= 4 && MAGICS.includes(buf.toString('latin1', at, at + 4));

/**
 * Parses one AV packet at the start of `buf`.
 * @param {Buffer} buf
 * @returns {null | 'invalid' | { type: number, channel: number, frameNo: number, total: number,
 *   ms: number, ext: object, dataStart: number, dataEnd: number }}
 *   null = not enough bytes yet; 'invalid' = not a packet (resynchronise)
 */
export function parseAvPacket(buf) {
  if (buf.length < AV_HEADER_LEN) return null;
  if (!hasMagicAt(buf, 0)) return 'invalid';
  const total = buf.readUInt32LE(12);
  const extLen = buf[22];
  if (total < AV_HEADER_LEN + extLen + AV_TRAILER_LEN || total > MAX_AV_PACKET_BYTES) return 'invalid';
  if (buf.length < total) return null;
  const trailer = buf.toString('latin1', total - AV_TRAILER_LEN, total - 4).toUpperCase();
  if (!MAGICS.includes(trailer) || buf.readUInt32LE(total - 4) !== total) return 'invalid';
  return {
    type: buf[4],
    channel: buf[6],
    frameNo: buf.readUInt32LE(8),
    total,
    ms: buf.readUInt16LE(20),
    ext: parseExtensions(buf.subarray(AV_HEADER_LEN, AV_HEADER_LEN + extLen)),
    dataStart: AV_HEADER_LEN + extLen,
    dataEnd: total - AV_TRAILER_LEN,
  };
}

/** @param {Buffer} buf @param {number} from @returns {number} index of the next magic, or -1 */
function findMagic(buf, from) {
  let best = -1;
  for (const magic of MAGICS) {
    const i = buf.indexOf(magic, from, 'latin1');
    if (i >= 0 && (best < 0 || i < best)) best = i;
  }
  return best;
}

/**
 * One parsed packet, rewritten as standard DHAV (ffmpeg's "dhav" demuxer reads it).
 * @typedef {{ type: number, keyframe: boolean, video: boolean, audio: boolean,
 *   audioCodec: string|undefined, frameNo: number, ms: number,
 *   codec: string|undefined, fps: number|undefined, width: number|undefined, height: number|undefined,
 *   dhav: Buffer, data: Buffer }} AvPacket
 */

/** @param {Buffer} raw  exactly one packet @param {ReturnType<typeof parseAvPacket>} info @returns {AvPacket} */
function toPacket(raw, info) {
  const dhav = Buffer.from(raw); // own copy: the stream buffer it came from is reused
  dhav.write('DHAV', 0, 'latin1');
  dhav.write('dhav', info.total - AV_TRAILER_LEN, 'latin1');
  return Object.freeze({
    type: info.type,
    keyframe: info.type === TYPE_I_FRAME,
    video: info.type === TYPE_I_FRAME || info.type === TYPE_P_FRAME,
    audio: info.type === TYPE_AUDIO,
    audioCodec: info.ext.audioCodec,
    frameNo: info.frameNo,
    ms: info.ms,
    codec: info.ext.codec,
    fps: info.ext.fps,
    width: info.ext.width,
    height: info.ext.height,
    dhav,
    data: dhav.subarray(info.dataStart, info.dataEnd),
  });
}

/**
 * Stateful demuxer: push transport payloads in order, get whole packets back. Skips garbage
 * (bytes that are not a packet) by searching for the next magic.
 * @returns {{ push: (payload: Buffer) => AvPacket[], skippedBytes: () => number }}
 */
export function createAvDemuxer() {
  let pending = Buffer.alloc(0);
  let skipped = 0;
  const drop = (n) => { skipped += n; pending = pending.subarray(n); };
  return {
    push(payload) {
      pending = pending.length ? Buffer.concat([pending, payload]) : payload;
      const out = [];
      for (;;) {
        const info = parseAvPacket(pending);
        if (info === null) break;
        if (info === 'invalid') {
          const next = findMagic(pending, 1);
          if (next < 0) { drop(Math.max(0, pending.length - 3)); break; } // keep a possible split magic
          drop(next);
          continue;
        }
        out.push(toPacket(pending.subarray(0, info.total), info));
        pending = pending.subarray(info.total);
      }
      if (!pending.length) pending = Buffer.alloc(0);
      return out;
    },
    skippedBytes: () => skipped,
  };
}

/**
 * Recorded video (playback and download) comes in 0xbb transport frames: the same CPAV packets,
 * cut the same way (header byte 8 = the 1-based channel). A 0xbb frame with NO payload marks the
 * end of the asked range (seen at the end of a completed download, KVMS capture of 21 Dec 2026).
 */
export const PLAYBACK_MEDIA_CMD = 0xbb;

/**
 * Parser for everything a media connection receives: f4 text replies, media and keepalive
 * answers. Throws from push() when the framing is lost (the connection must then be dropped).
 * @param {{ onF4?: (fields: Record<string, string>) => void, onPacket?: (p: AvPacket) => void,
 *   mediaCmd?: number, onEndOfData?: () => void }} handlers  mediaCmd: 0xbc live (default) or
 *   0xbb recorded; onEndOfData: an empty recorded-media frame (end of the asked range)
 * @returns {{ push: (chunk: Buffer) => void }}
 */
export function createSubChannelParser({ onF4 = () => {}, onPacket = () => {}, mediaCmd = MEDIA_CMD, onEndOfData = () => {} } = {}) {
  // Chunks are joined once per frame, and a header claiming more than 1 MB fails at once.
  const reader = createFrameReader({ maxPayload: MAX_TRANSPORT_PAYLOAD });
  const demux = createAvDemuxer();
  return {
    push(chunk) {
      let frames;
      try {
        frames = reader.push(chunk);
      } catch {
        throw new Error('Lost the media framing from the recorder.');
      }
      for (const { header, payload } of frames) {
        if (header[0] === mediaCmd) {
          if (!payload.length && mediaCmd === PLAYBACK_MEDIA_CMD) onEndOfData();
          else demux.push(payload).forEach(onPacket);
        } else if (header[0] === F4_CMD) onF4(parseF4(payload));
      }
    },
  };
}
