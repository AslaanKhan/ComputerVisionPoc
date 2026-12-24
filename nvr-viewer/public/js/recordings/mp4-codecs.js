// What a recording's MP4 holds (from its init segment), as the browser wants to be told before it
// plays it: 'video/mp4; codecs="hvc1.1.6.L153.B0,mp4a.40.2"'.
import { readBoxes } from '../replay/fmp4.js';

const hex = (n) => n.toString(16).toUpperCase();
const hex2 = (n) => hex(n).padStart(2, '0');
/** Bytes of a sample entry before its own boxes: video and sound. */
const VISUAL_BYTES = 86;
const SOUND_BYTES = 36;

const inside = (bytes, box, skip = 8) => readBoxes(bytes, box.start + skip, box.start + box.size);
const find = (bytes, box, ...types) => types.reduce((at, type) => (at ? inside(bytes, at).find((b) => b.type === type) : undefined), box);

/** "avc1.640028" from an avcC box. */
const avcOf = (b, at) => `avc1.${hex2(b[at + 9])}${hex2(b[at + 10])}${hex2(b[at + 11])}`;

/** "hvc1.1.6.L153.B0" from an hvcC box (ISO 14496-15, annex E). */
function hevcOf(b, at) {
  const head = b[at + 9];
  const compat = (((b[at + 10] << 24) | (b[at + 11] << 16) | (b[at + 12] << 8) | b[at + 13]) >>> 0).toString(2).padStart(32, '0');
  const flipped = parseInt([...compat].reverse().join(''), 2);
  const limits = [...b.subarray(at + 14, at + 20)];
  while (limits.length && limits.at(-1) === 0) limits.pop();
  const space = ['', 'A', 'B', 'C'][head >> 6];
  return [`hvc1.${space}${head & 0x1f}`, hex(flipped), `${head & 0x20 ? 'H' : 'L'}${b[at + 20]}`, ...limits.map(hex)].join('.');
}

/**
 * @param {Uint8Array} init  an init segment (ftyp and moov)
 * @returns {{ mime: string, video: string, hasSound: boolean, init: Uint8Array }|null}
 *   init: the same, with H.265 named the way every browser takes it (hvc1); null: no video it knows
 */
export function readCodecs(init) {
  const bytes = new Uint8Array(init); // a copy: the name of the codec is changed in it
  const moov = readBoxes(bytes).find((b) => b.type === 'moov');
  if (!moov) return null;
  let video = '';
  let sound = '';
  for (const trak of inside(bytes, moov).filter((b) => b.type === 'trak')) {
    const stsd = find(bytes, trak, 'mdia', 'minf', 'stbl', 'stsd');
    const entry = stsd && inside(bytes, stsd, 16)[0];
    if (!entry) continue;
    const config = (type) => inside(bytes, entry, VISUAL_BYTES).find((b) => b.type === type);
    if (entry.type === 'avc1' && config('avcC')) video = avcOf(bytes, config('avcC').start);
    if ((entry.type === 'hev1' || entry.type === 'hvc1') && config('hvcC')) {
      video = hevcOf(bytes, config('hvcC').start);
      bytes.set([0x68, 0x76, 0x63, 0x31], entry.start + 4);
    }
    if (entry.type === 'mp4a' && entry.size > SOUND_BYTES) sound = 'mp4a.40.2';
  }
  if (!video) return null;
  return { mime: `video/mp4; codecs="${[video, sound].filter(Boolean).join(',')}"`, video, hasSound: Boolean(sound), init: bytes };
}
