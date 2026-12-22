// A plain zip file (no compression: video does not shrink) written from files on disk and small
// texts. Each entry's CRC-32 and size are known before writing (file-digest.js), so the file is
// written in one pass. Zip files over 4 GB need ZIP64, which this does not write: it refuses.
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const END_SIG = 0x06054b50;
const VERSION = 20;
/** Bit 11: names are UTF-8. */
const FLAGS = 0x0800;
const LOCAL_BYTES = 30;
const CENTRAL_BYTES = 46;
const END_BYTES = 22;
const MAX_U32 = 0xffffffff;
const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export class ZipTooLargeError extends Error {
  constructor() {
    super('The pack would be larger than 4 GB, which a zip file cannot hold here. Save a shorter part of the recording.');
    this.name = 'ZipTooLargeError';
  }
}

/** MS-DOS date and time (local time), as zip files keep them. @param {Date} date */
export function dosDateTime(date) {
  const year = Math.min(Math.max(date.getFullYear(), 1980), 2107);
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

function localHeader(entry, name, stamp) {
  const head = Buffer.alloc(LOCAL_BYTES);
  head.writeUInt32LE(LOCAL_SIG, 0);
  head.writeUInt16LE(VERSION, 4);
  head.writeUInt16LE(FLAGS, 6);
  head.writeUInt16LE(0, 8); // stored
  head.writeUInt16LE(stamp.time, 10);
  head.writeUInt16LE(stamp.date, 12);
  head.writeUInt32LE(entry.crc32 >>> 0, 14);
  head.writeUInt32LE(entry.size, 18);
  head.writeUInt32LE(entry.size, 22);
  head.writeUInt16LE(name.length, 26);
  head.writeUInt16LE(0, 28);
  return Buffer.concat([head, name]);
}

function centralHeader(entry, name, stamp, offset) {
  const head = Buffer.alloc(CENTRAL_BYTES);
  head.writeUInt32LE(CENTRAL_SIG, 0);
  head.writeUInt16LE(VERSION, 4);
  head.writeUInt16LE(VERSION, 6);
  head.writeUInt16LE(FLAGS, 8);
  head.writeUInt16LE(0, 10);
  head.writeUInt16LE(stamp.time, 12);
  head.writeUInt16LE(stamp.date, 14);
  head.writeUInt32LE(entry.crc32 >>> 0, 16);
  head.writeUInt32LE(entry.size, 20);
  head.writeUInt32LE(entry.size, 24);
  head.writeUInt16LE(name.length, 28);
  // extra, comment, disk, internal and external attributes stay 0
  head.writeUInt32LE(offset, 42);
  return Buffer.concat([head, name]);
}

function endRecord(count, centralSize, centralOffset) {
  const end = Buffer.alloc(END_BYTES);
  end.writeUInt32LE(END_SIG, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(centralOffset, 16);
  return end;
}

/**
 * @typedef {{ name: string, crc32: number, size: number, path?: string, data?: Buffer }} ZipEntry
 *   path: a file to copy in; data: the bytes themselves (small texts)
 */

/** Throws unless every name is plain and the whole zip fits in 4 GB. @param {ZipEntry[]} entries */
export function checkZip(entries) {
  if (!entries.length || entries.length > 1000) throw new Error('A pack needs between 1 and 1000 files.');
  const names = new Set();
  let total = END_BYTES;
  for (const e of entries) {
    if (!SAFE_NAME_RE.test(e.name) || names.has(e.name)) throw new Error(`Not a usable file name in a pack: ${e.name}`);
    names.add(e.name);
    total += LOCAL_BYTES + CENTRAL_BYTES + 2 * Buffer.byteLength(e.name) + e.size;
  }
  if (total > MAX_U32) throw new ZipTooLargeError();
  return total;
}

/**
 * Writes the zip to `outPath`.
 * @param {string} outPath @param {ZipEntry[]} entries @param {{ date?: Date }} [opts]
 * @returns {Promise<number>} bytes written
 */
export async function writeZip(outPath, entries, { date = new Date() } = {}) {
  const expected = checkZip(entries);
  const stamp = dosDateTime(date);
  const out = createWriteStream(outPath, { mode: 0o600 });
  const write = (buf) => new Promise((resolve, reject) => out.write(buf, (err) => (err ? reject(err) : resolve())));
  const closed = new Promise((resolve, reject) => { out.on('close', resolve); out.on('error', reject); });
  try {
    let offset = 0;
    const central = [];
    for (const entry of entries) {
      const name = Buffer.from(entry.name, 'utf8');
      const head = localHeader(entry, name, stamp);
      central.push(centralHeader(entry, name, stamp, offset));
      await write(head);
      if (entry.path) await pipeline(createReadStream(entry.path), out, { end: false });
      else await write(entry.data);
      offset += head.length + entry.size;
    }
    const directory = Buffer.concat(central);
    await write(directory);
    await write(endRecord(entries.length, directory.length, offset));
    out.end();
    await closed;
    if (out.bytesWritten !== expected) throw new Error('A file changed while the pack was being written.');
    return expected;
  } catch (err) {
    out.destroy();
    throw err;
  }
}
