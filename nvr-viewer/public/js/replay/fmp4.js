// Just enough fragmented MP4 (what go2rtc sends the live player) to keep a replay buffer: box
// headers, the video track and its timescale from the init segment, and for each fragment its
// start time and whether it starts on a keyframe. Works on Uint8Array (browser) and Buffer (tests).

const NON_SYNC = 0x00010000;
/** go2rtc's video timescale, used when the init segment does not say. */
const DEFAULT_TIMESCALE = 90000;

/**
 * @typedef {{ type: string, start: number, size: number }} Box
 * @typedef {{ videoTrackId: number|null, timescale: number }} InitInfo
 * @typedef {{ hasVideo: boolean, time: number|null, isKey: boolean }} FragmentInfo
 *   time: the video's decode time in seconds; isKey: the video starts on a keyframe
 */

const viewOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const typeAt = (bytes, at) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);

/**
 * Boxes of `bytes` between `start` and `end`. Stops at a box that is cut off.
 * @param {Uint8Array} bytes @param {number} [start] @param {number} [end] @returns {Box[]}
 */
export function readBoxes(bytes, start = 0, end = bytes.length) {
  const view = viewOf(bytes);
  const boxes = [];
  let at = start;
  while (at + 8 <= end) {
    let size = view.getUint32(at);
    if (size === 1 && at + 16 <= end) size = Number(view.getBigUint64(at + 8));
    else if (size === 0) size = end - at;
    if (size < 8 || at + size > end) break;
    boxes.push({ type: typeAt(bytes, at + 4), start: at, size });
    at += size;
  }
  return boxes;
}

const children = (bytes, box, skip = 8) => readBoxes(bytes, box.start + skip, box.start + box.size);
const child = (bytes, box, type) => children(bytes, box).find((b) => b.type === type);

/** The first box's type, e.g. "ftyp" (an init segment) or "moof" (a fragment). @param {Uint8Array} bytes */
export const firstBoxType = (bytes) => (bytes.length >= 8 ? typeAt(bytes, 4) : '');

/** @param {Uint8Array} bytes @returns {boolean} whether this is an init segment (ftyp/moov) */
export const isInitSegment = (bytes) => ['ftyp', 'moov'].includes(firstBoxType(bytes));

/** track_ID of a tkhd box (versions 0 and 1). */
function trackIdOf(bytes, tkhd) {
  const version = bytes[tkhd.start + 8];
  return viewOf(bytes).getUint32(tkhd.start + (version === 1 ? 28 : 20));
}

/** timescale of an mdhd box (versions 0 and 1). */
function timescaleOf(bytes, mdhd) {
  const version = bytes[mdhd.start + 8];
  return viewOf(bytes).getUint32(mdhd.start + (version === 1 ? 28 : 20));
}

/**
 * The video track and its timescale. Without a "vide" handler the first track is taken.
 * @param {Uint8Array} bytes @returns {InitInfo|null}
 */
export function readInit(bytes) {
  const moov = readBoxes(bytes).find((b) => b.type === 'moov');
  if (!moov) return null;
  const tracks = children(bytes, moov).filter((b) => b.type === 'trak').map((trak) => {
    const tkhd = child(bytes, trak, 'tkhd');
    const mdia = child(bytes, trak, 'mdia');
    const mdhd = mdia && child(bytes, mdia, 'mdhd');
    const hdlr = mdia && child(bytes, mdia, 'hdlr');
    return {
      id: tkhd ? trackIdOf(bytes, tkhd) : null,
      timescale: mdhd ? timescaleOf(bytes, mdhd) : 0,
      handler: hdlr && hdlr.size >= 20 ? typeAt(bytes, hdlr.start + 16) : '',
    };
  });
  const video = tracks.find((t) => t.handler === 'vide') ?? null;
  const chosen = video ?? tracks[0];
  if (!chosen) return null;
  return { videoTrackId: video?.id ?? null, timescale: chosen.timescale || DEFAULT_TIMESCALE };
}

/** default_sample_flags of a tfhd box, or null. */
function tfhdFlags(bytes, tfhd) {
  const view = viewOf(bytes);
  const flags = view.getUint32(tfhd.start + 8) & 0xffffff;
  let at = tfhd.start + 16; // after version/flags and the track id
  if (flags & 0x01) at += 8;
  if (flags & 0x02) at += 4;
  if (flags & 0x08) at += 4;
  if (flags & 0x10) at += 4;
  return flags & 0x20 ? view.getUint32(at) : null;
}

/** The first sample's flags from a trun box, or `fallback`. */
function firstSampleFlags(bytes, trun, fallback) {
  const view = viewOf(bytes);
  const flags = view.getUint32(trun.start + 8) & 0xffffff;
  const count = view.getUint32(trun.start + 12);
  let at = trun.start + 16;
  if (flags & 0x01) at += 4;
  if (flags & 0x04) return view.getUint32(at);
  if (!(flags & 0x400) || count === 0) return fallback;
  if (flags & 0x100) at += 4;
  if (flags & 0x200) at += 4;
  return at + 4 <= trun.start + trun.size ? view.getUint32(at) : fallback;
}

/** Decode time of a traf's tfdt box, in the track's units. */
function baseTime(bytes, tfdt) {
  if (!tfdt) return null;
  const view = viewOf(bytes);
  return bytes[tfdt.start + 8] === 1 ? Number(view.getBigUint64(tfdt.start + 12)) : view.getUint32(tfdt.start + 12);
}

/**
 * The video part of a fragment (a message may hold audio only).
 * @param {Uint8Array} bytes @param {InitInfo} init @returns {FragmentInfo}
 */
export function readFragment(bytes, init) {
  for (const moof of readBoxes(bytes).filter((b) => b.type === 'moof')) {
    for (const traf of children(bytes, moof).filter((b) => b.type === 'traf')) {
      const tfhd = child(bytes, traf, 'tfhd');
      if (!tfhd) continue;
      const trackId = viewOf(bytes).getUint32(tfhd.start + 12);
      if (init.videoTrackId !== null && trackId !== init.videoTrackId) continue;
      const trun = child(bytes, traf, 'trun');
      const flags = trun ? firstSampleFlags(bytes, trun, tfhdFlags(bytes, tfhd)) : tfhdFlags(bytes, tfhd);
      const time = baseTime(bytes, child(bytes, traf, 'tfdt'));
      return { hasVideo: true, time: time === null ? null : time / init.timescale, isKey: flags === null ? true : (flags & NON_SYNC) === 0 };
    }
  }
  return { hasVideo: false, time: null, isKey: false };
}
