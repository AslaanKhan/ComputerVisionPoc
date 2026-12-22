// Playback at another speed: the recorder then sends its recording faster (2×-8×) or slower
// (1/2-1/8) than real time, but each packet keeps the time it was recorded. The browser plays
// by those times, so it would fall behind (fast) or stall between frames (slow). The retimer
// rewrites each DHAV packet's time so it plays at the pace the recorder sends it.
//
// ffmpeg's "dhav" demuxer takes a packet's time from two header fields: the packed date
// (bytes 16..19, whole seconds) and a 16-bit millisecond counter (bytes 20..21) that only
// spaces the packets within one second. Both are rewritten together from one output clock
// (in ms): output += (this packet's counter - the previous one's) / rate. Byte 23 is a sum of
// header bytes 0..22 (checked on the 21 Dec 2026 capture); it is kept consistent.
// Until the rate first changes, packets pass through untouched.

const DATE_AT = 16;
const MS_AT = 20;
const CHECKSUM_AT = 23;
/** Within a minute the 16-bit counter is trusted; beyond that, the date says how far it was. */
const COUNTER_TRUST_MS = 60_000;

/** Packed DHAV date (u32) -> clock seconds. @param {number} packed @returns {number} */
export function unpackDate(packed) {
  const sec = packed & 0x3f;
  const min = (packed >>> 6) & 0x3f;
  const hour = (packed >>> 12) & 0x1f;
  const day = (packed >>> 17) & 0x1f;
  const month = (packed >>> 22) & 0x0f;
  const year = ((packed >>> 26) & 0x3f) + 2000;
  return Date.UTC(year, month - 1, day, hour, min, sec) / 1000;
}

/** Clock seconds -> packed DHAV date (u32). @param {number} secs @returns {number} */
export function packDate(secs) {
  const d = new Date(secs * 1000);
  return (((d.getUTCFullYear() - 2000) & 0x3f) * 2 ** 26)
    + ((d.getUTCMonth() + 1) << 22) + (d.getUTCDate() << 17) + (d.getUTCHours() << 12)
    + (d.getUTCMinutes() << 6) + d.getUTCSeconds();
}

/** How far (ms) this packet is after the previous one, from the counter, checked against the date. */
function stepMs(counter, date, last) {
  const byCounter = (counter - last.counter + 0x10000) % 0x10000;
  const byDate = (date - last.date) * 1000;
  if (byDate >= 0 && byDate <= COUNTER_TRUST_MS) return byCounter;
  return Math.max(0, byDate);
}

/** A copy of `dhav` with its date and counter set, and its checksum kept consistent. */
function withTime(dhav, outMs, outCounter) {
  const out = Buffer.from(dhav);
  const before = sumOf(out, DATE_AT, MS_AT + 2);
  out.writeUInt32LE(packDate(Math.floor(outMs / 1000)) >>> 0, DATE_AT);
  out.writeUInt16LE(Math.round(outCounter) & 0xffff, MS_AT);
  out[CHECKSUM_AT] = (out[CHECKSUM_AT] - before + sumOf(out, DATE_AT, MS_AT + 2) + 0x10000) & 0xff;
  return out;
}

const sumOf = (buf, from, to) => { let s = 0; for (let i = from; i < to; i += 1) s += buf[i]; return s; };

/**
 * @returns {{ setRate: (rate: number) => void, apply: (dhav: Buffer) => Buffer, readonly rate: number,
 *   readonly mediaSecs: number }}
 *   apply takes one whole DHAV packet and returns the packet to send (the same Buffer until the
 *   rate first changes, then a retimed copy); mediaSecs: how far into the video (from its first
 *   packet, in the video's own time) the packets sent so far reach. A speed set now applies from
 *   there, which is how the page knows where in the video the new speed starts.
 */
export function createRetimer() {
  let rate = 1;
  let active = false;
  let last = null; // { counter, date }
  let outMs = 0;   // the output clock, as ffmpeg would read it (its whole seconds become the date)
  let outCounter = 0; // the output counter: the original one until the rate first changes
  let firstMs = 0; // the output clock at the first packet

  return {
    get rate() { return rate; },
    get mediaSecs() { return last ? (outMs - firstMs) / 1000 : 0; },
    setRate(next) {
      if (!(Number.isFinite(next) && next > 0)) throw new TypeError('Invalid rate.');
      if (next !== rate) active = true;
      rate = next;
    },
    apply(dhav) {
      if (dhav.length < 24) return dhav;
      const counter = dhav.readUInt16LE(MS_AT);
      const date = unpackDate(dhav.readUInt32LE(DATE_AT));
      if (!last) {
        outMs = date * 1000;
        firstMs = outMs;
        outCounter = counter;
      } else if (!active) {
        // ffmpeg's own reading while untouched: whole seconds from the date, steps within one.
        outMs = date === last.date ? outMs + stepMs(counter, date, last) : date * 1000;
        outCounter = counter;
      } else {
        // The counter goes on from where it was, so ffmpeg sees no jump within a second.
        const step = stepMs(counter, date, last) / rate;
        outMs += step;
        outCounter += step;
      }
      last = { counter, date };
      return active ? withTime(dhav, outMs, outCounter) : dhav;
    },
  };
}
