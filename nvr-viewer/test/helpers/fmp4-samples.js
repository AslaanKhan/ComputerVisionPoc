// Tiny fragmented-MP4 pieces shaped like go2rtc's (one video track, one sample per fragment), for
// the recorder tests.

export function box(type, ...parts) {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
}

const u32 = (...values) => {
  const b = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => b.writeUInt32BE(v >>> 0, i * 4));
  return b;
};

/** ftyp + moov with a tkhd (width × height) and an mdhd (timescale). */
export function initSegment({ width = 640, height = 360, timescale = 90000 } = {}) {
  const tkhd = box('tkhd', u32(0), Buffer.alloc(72), u32(width << 16, height << 16));
  const mdhd = box('mdhd', u32(0, 0, 0, timescale, 0, 0));
  return Buffer.concat([box('ftyp', Buffer.from('iso5\0\0\x02\0iso5', 'latin1')), box('moov', box('trak', tkhd, box('mdia', mdhd)))]);
}

/** moof + mdat for one sample starting at `time`, lasting `duration`, a keyframe or not. */
export function fragment({ seq = 1, time = 0, duration = 3600, key = false, bytes = 100 } = {}) {
  const tfhd = box('tfhd', u32(0x020028, 1, duration, key ? 0x02000000 : 0x01010000));
  const tfdt = box('tfdt', u32(0x01000000), Buffer.from(new BigUint64Array([0n]).buffer)); // placeholder, set below
  tfdt.writeBigUInt64BE(BigInt(time), 12);
  const trun = box('trun', u32(0x000001, 1, 0));
  const moof = box('moof', box('mfhd', u32(0, seq)), box('traf', tfhd, tfdt, trun));
  return Buffer.concat([moof, box('mdat', Buffer.alloc(bytes, seq & 0xff))]);
}

/** `count` fragments 40 ms apart, a keyframe every `gop`. */
export function fragments(count, { gop = 5, start = 0 } = {}) {
  return Array.from({ length: count }, (_, i) => fragment({ seq: start + i + 1, time: (start + i) * 3600, key: (start + i) % gop === 0 }));
}
