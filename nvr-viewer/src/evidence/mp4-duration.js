// How long an MP4 file plays, read from its movie header ("moov" > "mvhd") without running
// another program. Used by the export certificate for the time range the video really holds.
import { promises as fs } from 'node:fs';

const HEADER_BYTES = 16;
const MVHD_BYTES = 32;
/** A real file has a handful of top-level boxes; this stops a damaged one from looping. */
const MAX_BOXES = 10_000;

/**
 * Finds the first box of `type` between `start` and `end`.
 * @param {import('node:fs/promises').FileHandle} fh
 * @returns {Promise<{ body: number, end: number }|null>}
 */
async function findBox(fh, start, end, type) {
  const head = Buffer.alloc(HEADER_BYTES);
  let pos = start;
  for (let i = 0; i < MAX_BOXES && pos + 8 <= end; i += 1) {
    const { bytesRead } = await fh.read(head, 0, HEADER_BYTES, pos);
    if (bytesRead < 8) return null;
    let size = head.readUInt32BE(0);
    let headerSize = 8;
    if (size === 1) {
      if (bytesRead < HEADER_BYTES) return null;
      size = Number(head.readBigUInt64BE(8));
      headerSize = HEADER_BYTES;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) return null;
    if (head.toString('latin1', 4, 8) === type) return { body: pos + headerSize, end: pos + size };
    pos += size;
  }
  return null;
}

/**
 * @param {string} filePath
 * @returns {Promise<number|null>} seconds, or null when the file has no readable movie header
 */
export async function mp4DurationSecs(filePath) {
  let fh;
  try {
    fh = await fs.open(filePath, 'r');
    const { size } = await fh.stat();
    const moov = await findBox(fh, 0, size, 'moov');
    const mvhd = moov ? await findBox(fh, moov.body, moov.end, 'mvhd') : null;
    if (!mvhd || mvhd.end - mvhd.body < MVHD_BYTES) return null;
    const buf = Buffer.alloc(MVHD_BYTES);
    await fh.read(buf, 0, MVHD_BYTES, mvhd.body);
    const v1 = buf[0] === 1;
    const timescale = v1 ? buf.readUInt32BE(20) : buf.readUInt32BE(12);
    const duration = v1 ? Number(buf.readBigUInt64BE(24)) : buf.readUInt32BE(16);
    if (!timescale) return null;
    return Math.round((duration / timescale) * 1000) / 1000;
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}
