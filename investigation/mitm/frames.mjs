// Frame parsing and masking for the CP Plus (Dahua-family) private protocol.
// Every message = 32-byte header + payload; payload length is uint32 LE at offset 4.
// Pure functions only, so they can be unit-tested without a device.

export const HEADER_LEN = 32;
export const MAX_SANE_PAYLOAD = 8 * 1024 * 1024;

// Split a buffer into complete frames. Returns { frames, rest, broken }.
// `broken` = true when a header carries an absurd length (stream is not framed this way).
export function splitFrames(buf) {
  const frames = [];
  let off = 0;
  while (buf.length - off >= HEADER_LEN) {
    const len = buf.readUInt32LE(off + 4);
    if (len > MAX_SANE_PAYLOAD) return { frames, rest: buf.subarray(off), broken: true };
    if (buf.length - off < HEADER_LEN + len) break;
    frames.push(buf.subarray(off, off + HEADER_LEN + len));
    off += HEADER_LEN + len;
  }
  return { frames, rest: buf.subarray(off), broken: false };
}

const SECRET_KEY_RE = /("(?:[A-Za-z]*(?:[Pp]ass(?:word|wd)?|[Pp]wd|[Hh]ash|[Ss]ecret|[Tt]oken|[Ss]alt|[Ss]ignature|[Cc]ipher[Tt]ext|[Aa]uth(?:ority|Code)?))"\s*:\s*)("(?:[^"\\]|\\.)*"|[^,}\]\s]+)/g;

// Mask password-like JSON values and the binary login body ("user&&HASH").
export function maskText(text) {
  return text
    .replace(SECRET_KEY_RE, (_m, k) => `${k}"***"`)
    .replace(/&&[0-9A-Fa-f]{16,}/g, "&&***");
}

// Same-length masking of a whole frame, for the .bin files: overwrite the hash after "&&".
export function maskFrameBytes(frame) {
  const amp = frame.indexOf("&&", HEADER_LEN);
  if (amp < 0) return frame;
  const out = Buffer.from(frame);
  for (let i = amp + 2; i < out.length && isHex(out[i]); i++) out[i] = 0x2a;
  return out;
}

function isHex(b) {
  return (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66);
}

function looksText(buf) {
  if (buf.length === 0) return false;
  let printable = 0;
  const n = Math.min(buf.length, 512);
  for (let i = 0; i < n; i++) {
    const b = buf[i];
    if ((b >= 0x20 && b < 0x7f) || b === 0x0a || b === 0x0d || b === 0x09) printable++;
  }
  return printable / n > 0.9;
}

// One readable log entry for a frame.
export function describeFrame(frame) {
  const header = frame.subarray(0, HEADER_LEN);
  const payload = frame.subarray(HEADER_LEN);
  const cmd = header[0].toString(16).padStart(2, "0");
  const info = {
    cmd,
    headerHex: header.toString("hex"),
    payloadLen: payload.length,
  };
  if (payload.length === 0) return info;
  // Media: Dahua "DHAV" packets.
  const dhav = payload.indexOf("DHAV");
  if (dhav >= 0 && dhav < 64) info.media = `DHAV@${dhav}`;
  if (!info.media && looksText(payload)) {
    // JSON may be followed by a NUL or binary tail.
    const text = payload.toString("latin1").replace(/\0+$/, "");
    info.text = maskText(text.length > 8000 ? `${text.slice(0, 8000)} ...[${text.length}B]` : text);
  } else {
    info.hex64 = maskText(payload.subarray(0, 64).toString("hex"));
  }
  return info;
}

// Flag anything that looks like an address or port handed to the client.
export function findAddressHints(text) {
  if (!text) return [];
  const hints = new Set();
  for (const m of text.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{2,5})?\b/g)) hints.add(m[0]);
  for (const m of text.matchAll(/"[A-Za-z]*Port[A-Za-z]*"\s*:\s*\d+/g)) hints.add(m[0]);
  for (const m of text.matchAll(/rtsp:\/\/[^"\s]+/gi)) hints.add(m[0].replace(/\/\/[^@/]*@/, "//***@"));
  return [...hints];
}
