// G.711 µ-law for two-way talk: the microphone is brought down to 8 kHz mono and encoded here,
// the recorder's audio is decoded here. Pure functions (ITU-T G.711).

const BIAS = 0x84;
const CLIP = 32635;
export const TALK_RATE = 8000;
/** 20 ms of 8 kHz audio: one frame for the gateway. */
export const FRAME_BYTES = 160;

/** One 16-bit sample to µ-law. @param {number} sample @returns {number} */
export function linearToMulaw(sample) {
  let s = Math.max(-CLIP, Math.min(CLIP, Math.round(sample)));
  const sign = s < 0 ? 0x80 : 0;
  if (sign) s = -s;
  s += BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exponent > 0; mask >>= 1) exponent -= 1;
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

/** One µ-law byte to a 16-bit sample. @param {number} byte @returns {number} */
export function mulawToLinear(byte) {
  const u = ~byte & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  const magnitude = (((mantissa << 3) + BIAS) << exponent) - BIAS;
  return sign ? -magnitude : magnitude;
}

/**
 * Float samples (-1..1) at `inRate` to 16-bit samples at 8 kHz (each output sample is the
 * average of the input samples it covers, a simple low-pass).
 * @param {Float32Array} input @param {number} inRate @returns {Int16Array}
 */
export function downsampleTo8k(input, inRate) {
  const ratio = inRate / TALK_RATE;
  const out = new Int16Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i += 1) {
    const from = Math.floor(i * ratio);
    const to = Math.max(from + 1, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = from; j < to; j += 1) sum += input[j];
    out[i] = Math.max(-1, Math.min(1, sum / (to - from))) * 32767;
  }
  return out;
}

/** @param {Int16Array} samples @returns {Uint8Array} */
export const encodeMulaw = (samples) => Uint8Array.from(samples, linearToMulaw);

/** @param {Uint8Array} bytes @returns {Float32Array} samples -1..1 */
export const decodeMulaw = (bytes) => Float32Array.from(bytes, (b) => mulawToLinear(b) / 32768);
