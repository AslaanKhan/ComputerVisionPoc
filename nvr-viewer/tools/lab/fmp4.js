// Just enough of fragmented MP4 (what go2rtc sends a browser) to record it: box headers, the
// picture size and timescale from the init segment, and for each fragment its start time, length
// and whether it starts on a keyframe. When a file is finished a `sidx` box (an index of its
// keyframe groups) is written into room kept free after the init segment, so a browser can show
// the file's length and jump straight to any minute without reading everything before it.

export const RESERVED_BYTES = 64 * 1024; // room for ~5,400 index entries: a 10-minute file needs ~300-600
const SIDX_HEAD = 40; // box header, version/flags, ids, times, offsets, count (version 1)
const SIDX_ENTRY = 12;
const FREE_HEAD = 8;
const NON_SYNC = 0x00010000;

/** Top-level boxes of `buf` between `start` and `end`: { type, start, size }. Stops at a cut box. */
export function readBoxes(buf, start = 0, end = buf.length) {
  const boxes = [];
  let at = start;
  while (at + 8 <= end) {
    let size = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    if (size === 1 && at + 16 <= end) size = Number(buf.readBigUInt64BE(at + 8));
    else if (size === 0) size = end - at;
    if (size < 8 || at + size > end) break;
    boxes.push({ type, start: at, size });
    at += size;
  }
  return boxes;
}

const child = (buf, box, type, skip = 8) => readBoxes(buf, box.start + skip, box.start + box.size).find((b) => b.type === type);

/** The first track's timescale and picture size from an init segment (ftyp + moov), or null. */
export function readInit(buf) {
  const moov = readBoxes(buf).find((b) => b.type === 'moov');
  const trak = moov && child(buf, moov, 'trak');
  const tkhd = trak && child(buf, trak, 'tkhd');
  const mdia = trak && child(buf, trak, 'mdia');
  const mdhd = mdia && child(buf, mdia, 'mdhd');
  if (!tkhd || !mdhd) return null;
  const tkVersion = buf[tkhd.start + 8];
  const sizeAt = tkhd.start + tkhd.size - 8; // width and height are the box's last 8 bytes (16.16 fixed point)
  const mdVersion = buf[mdhd.start + 8];
  const timescale = buf.readUInt32BE(mdhd.start + 12 + (mdVersion === 1 ? 16 : 8));
  if (!timescale || tkVersion > 1) return null;
  return { timescale, width: buf.readUInt32BE(sizeAt) >>> 16, height: buf.readUInt32BE(sizeAt + 4) >>> 16 };
}

function readTfhd(buf, box) {
  const flags = buf.readUInt32BE(box.start + 8) & 0xffffff;
  let at = box.start + 16; // after version/flags and track id
  if (flags & 0x01) at += 8;
  if (flags & 0x02) at += 4;
  const out = { duration: 0, flags: null };
  if (flags & 0x08) { out.duration = buf.readUInt32BE(at); at += 4; }
  if (flags & 0x10) at += 4;
  if (flags & 0x20) out.flags = buf.readUInt32BE(at);
  return out;
}

function readTrun(buf, box, defaults) {
  const flags = buf.readUInt32BE(box.start + 8) & 0xffffff;
  const count = buf.readUInt32BE(box.start + 12);
  let at = box.start + 16;
  if (flags & 0x01) at += 4;
  let firstFlags = defaults.flags;
  if (flags & 0x04) { firstFlags = buf.readUInt32BE(at); at += 4; }
  const fields = [0x100, 0x200, 0x400, 0x800].filter((f) => flags & f);
  let duration = 0;
  for (let i = 0; i < count && at + fields.length * 4 <= box.start + box.size; i += 1) {
    for (const f of fields) {
      const v = buf.readUInt32BE(at);
      if (f === 0x100) duration += v;
      if (f === 0x400 && i === 0 && !(flags & 0x04)) firstFlags = v;
      at += 4;
    }
    if (!(flags & 0x100)) duration += defaults.duration;
  }
  return { duration, firstFlags };
}

/** A moof's decode start time, total duration (both in the track's timescale) and keyframe flag. */
export function readFragment(buf, moof) {
  const traf = child(buf, moof, 'traf');
  const tfhd = traf && child(buf, traf, 'tfhd');
  if (!tfhd) return null;
  const tfdt = child(buf, traf, 'tfdt');
  const baseTime = !tfdt ? 0 : buf[tfdt.start + 8] === 1 ? Number(buf.readBigUInt64BE(tfdt.start + 12)) : buf.readUInt32BE(tfdt.start + 12);
  const trun = child(buf, traf, 'trun');
  const { duration, firstFlags } = trun ? readTrun(buf, trun, readTfhd(buf, tfhd)) : { duration: 0, firstFlags: null };
  return { baseTime, duration, isKey: firstFlags === null ? true : (firstFlags & NON_SYNC) === 0 };
}

/** An empty `free` box of `size` bytes. */
export function freeBox(size) {
  const box = Buffer.alloc(size);
  box.writeUInt32BE(size, 0);
  box.write('free', 4, 'latin1');
  return box;
}

/**
 * Collects a file's fragments into keyframe groups: { offset, size, time, duration }.
 * Fragments must be added in file order, back to back.
 */
export function createIndexer() {
  const groups = [];
  let end = 0;
  return {
    add({ offset, size, baseTime, duration, isKey }) {
      const last = groups.at(-1);
      if (isKey || !last) groups.push({ offset, size, time: baseTime, duration });
      else {
        last.size = offset + size - last.offset;
        last.duration = baseTime + duration - last.time;
      }
      end = offset + size;
    },
    groups: () => groups.map((g) => ({ ...g })),
    get end() { return end; },
    get duration() { return groups.length ? groups.at(-1).time + groups.at(-1).duration - groups[0].time : 0; },
  };
}

/** Joins neighbouring groups so at most `max` remain. */
export function mergeGroups(groups, max) {
  if (groups.length <= max) return groups;
  const per = Math.ceil(groups.length / max);
  const out = [];
  for (let i = 0; i < groups.length; i += per) {
    const part = groups.slice(i, i + per);
    const last = part.at(-1);
    out.push({ offset: part[0].offset, size: last.offset + last.size - part[0].offset, time: part[0].time, duration: last.time + last.duration - part[0].time });
  }
  return out;
}

/**
 * Exactly `reserved` bytes to write at `at`: a sidx for `groups` (version 1, one track) then a
 * free box filling the rest. Groups must follow straight on from `at + reserved`.
 */
export function indexBytes(groups, { timescale, at, reserved = RESERVED_BYTES }) {
  const max = Math.floor((reserved - SIDX_HEAD - FREE_HEAD) / SIDX_ENTRY);
  const refs = mergeGroups(groups, max);
  const size = SIDX_HEAD + refs.length * SIDX_ENTRY;
  const out = freeBox(reserved);
  out.writeUInt32BE(size, 0);
  out.write('sidx', 4, 'latin1');
  out.writeUInt32BE(0x01000000, 8); // version 1, no flags
  out.writeUInt32BE(1, 12); // reference id: the track
  out.writeUInt32BE(timescale, 16);
  out.writeBigUInt64BE(BigInt(refs[0]?.time ?? 0), 20);
  out.writeBigUInt64BE(BigInt(refs.length ? refs[0].offset - (at + size) : 0), 28);
  out.writeUInt16BE(refs.length, 38);
  refs.forEach((r, i) => {
    const p = SIDX_HEAD + i * SIDX_ENTRY;
    out.writeUInt32BE(r.size & 0x7fffffff, p);
    out.writeUInt32BE(Math.min(r.duration, 0xffffffff), p + 4);
    out.writeUInt32BE(0x90000000, p + 8); // starts with a keyframe (SAP type 1)
  });
  const rest = reserved - size;
  out.writeUInt32BE(rest, size);
  out.write('free', size + 4, 'latin1');
  return out;
}
