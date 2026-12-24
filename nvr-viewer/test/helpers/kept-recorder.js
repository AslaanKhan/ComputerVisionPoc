// A made-up recorder for the kept recordings: MPEG-PS as a Hikvision writes it (each picture starts a
// pack with the clock), and a source that answers by time as the real ones do. Nothing is contacted.
import { createPsSplitter } from '../../src/kept/ps-scan.js';
import { parseClock } from '../../src/recordings/clock.js';

export const T0 = parseClock('2026-12-21T10:00:00');
export const GOP_SECS = 2;
const CLOCK_HZ = 90_000;
const WRAP = 2 ** 33;

/** An MPEG-2 pack header for a clock in ticks. */
export function packHeader(ticks) {
  const t = Math.round(ticks) % WRAP;
  const b = Buffer.alloc(14);
  b.writeUInt32BE(0x1ba, 0);
  b[4] = 0x44 | (Math.floor(t / 2 ** 30) << 3) | (Math.floor(t / 2 ** 28) & 3);
  b[5] = Math.floor(t / 2 ** 20) & 0xff;
  b[6] = ((Math.floor(t / 2 ** 15) & 0x1f) << 3) | 4 | ((t >> 13) & 3);
  b[7] = (t >> 5) & 0xff;
  b[8] = ((t & 0x1f) << 3) | 4;
  b[9] = 1; b[12] = 3; b[13] = 0xf8;
  return b;
}

/** One picture: a pack and one video packet. Its body holds a false pack header, as video bytes may. */
export function picture({ ticks, isKey, codec = 'h264', size = 200, fill = 0x55 }) {
  const nal = codec === 'h265' ? (isKey ? [0x40, 1] : [0x02, 1]) : (isKey ? [0x67, 0x64] : [0x61, 0x9a]);
  const body = Buffer.concat([Buffer.from([0, 0, 0, 1, ...nal]), Buffer.from([0, 0, 1, 0xba]), Buffer.alloc(size, fill)]);
  const head = Buffer.from([0, 0, 1, 0xe0, 0, 0, 0x80, 0, 0]);
  head.writeUInt16BE(3 + body.length, 4);
  return Buffer.concat([packHeader(ticks), head, body]);
}

/** Recording seconds [from, to) with a keyframe every GOP_SECS, one picture a second; `secs` are clock seconds. */
export function recording(from, to, { zero = 0, codec } = {}) {
  const parts = [];
  for (let s = from; s < to; s += 1) {
    parts.push(picture({ ticks: zero + (s - T0) * CLOCK_HZ, isKey: (s - T0) % GOP_SECS === 0, codec, fill: 0x10 + ((s - T0) % 200) }));
  }
  return Buffer.concat(parts);
}

/**
 * A source for parts.js: `files` are the recorded spans; an answer starts at the first keyframe from the
 * moment asked, inside one file, and ends where asked or where that file ends.
 */
export function madeUpOrigin({ files, zero = 0, delayMs = 0, chunkBytes = 700, fails = () => null }) {
  const asked = [];
  let stops = 0;
  const origin = {
    splitter: createPsSplitter,
    timeOf: (id) => T0 + (((id - zero) % WRAP) + WRAP) % WRAP / CLOCK_HZ,
    request({ start, end }, { onInput, onEnd }) {
      asked.push({ start, end });
      let isOver = false;
      const run = async () => {
        await new Promise((r) => { setTimeout(r, delayMs); });
        const err = fails(asked.length);
        if (err) { if (!isOver) onEnd(err); return; }
        const file = files.find((f) => f.to > start);
        const first = file ? Math.max(file.from, T0 + Math.ceil((start - T0) / GOP_SECS) * GOP_SECS) : null;
        if (file && first < Math.min(end, file.to)) {
          const all = recording(first, Math.min(end, file.to), { zero });
          for (let i = 0; i < all.length && !isOver; i += chunkBytes) onInput(all.subarray(i, i + chunkBytes));
        }
        if (!isOver) onEnd();
      };
      run();
      return () => { isOver = true; stops += 1; };
    },
  };
  return { origin, asked, stops: () => stops };
}
