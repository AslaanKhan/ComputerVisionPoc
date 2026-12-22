// Fingerprints of a file for an evidence pack: its SHA-256 (for the certificate) and its CRC-32
// (for the zip), read in one pass so a large video is read from disk once.
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';

/**
 * @typedef {{ sha256: string, crc32: number, size: number }} Digest
 */

/** @param {Buffer} data @returns {Digest} */
export function digestBuffer(data) {
  return Object.freeze({
    sha256: createHash('sha256').update(data).digest('hex'),
    crc32: crc32(data) >>> 0,
    size: data.length,
  });
}

/** @param {string} filePath @returns {Promise<Digest>} */
export async function digestFile(filePath) {
  const hash = createHash('sha256');
  let crc = 0;
  let size = 0;
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
    crc = crc32(chunk, crc);
    size += chunk.length;
  }
  return Object.freeze({ sha256: hash.digest('hex'), crc32: crc >>> 0, size });
}
