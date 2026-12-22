// Reads a stored (uncompressed) zip file back for tests: its central directory and each entry's
// bytes, checking every CRC-32 against the data.
import { crc32 } from 'node:zlib';

/** @param {Buffer} zip @returns {Map<string, Buffer>} */
export function readZip(zip) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error('no end record');
  const count = zip.readUInt16LE(end + 10);
  const centralSize = zip.readUInt32LE(end + 12);
  const centralOffset = zip.readUInt32LE(end + 16);
  if (centralOffset + centralSize !== end) throw new Error('central directory is not where the end record says');
  const files = new Map();
  let pos = centralOffset;
  for (let i = 0; i < count; i += 1) {
    if (zip.readUInt32LE(pos) !== 0x02014b50) throw new Error('bad central header');
    const crc = zip.readUInt32LE(pos + 16);
    const size = zip.readUInt32LE(pos + 24);
    const nameLen = zip.readUInt16LE(pos + 28);
    const local = zip.readUInt32LE(pos + 42);
    const name = zip.toString('utf8', pos + 46, pos + 46 + nameLen);
    if (zip.readUInt32LE(local) !== 0x04034b50) throw new Error(`bad local header for ${name}`);
    if (zip.readUInt16LE(local + 8) !== 0) throw new Error('not stored');
    const dataStart = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(dataStart, dataStart + size);
    if ((crc32(data) >>> 0) !== crc) throw new Error(`CRC mismatch for ${name}`);
    files.set(name, data);
    pos += 46 + nameLen + zip.readUInt16LE(pos + 30) + zip.readUInt16LE(pos + 32);
  }
  return files;
}

/** A tiny MP4 with only what the duration reader needs: ftyp, then moov > mvhd. */
export function tinyMp4({ timescale = 1000, duration = 61_500, version = 0, mdat = 64 } = {}) {
  const box = (type, body) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + body.length, 0);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, body]);
  };
  const mvhd = Buffer.alloc(version === 1 ? 112 : 100);
  mvhd[0] = version;
  if (version === 1) { mvhd.writeUInt32BE(timescale, 20); mvhd.writeBigUInt64BE(BigInt(duration), 24); }
  else { mvhd.writeUInt32BE(timescale, 12); mvhd.writeUInt32BE(duration, 16); }
  return Buffer.concat([
    box('ftyp', Buffer.from('isom\0\0\x02\0isomiso2', 'latin1')),
    box('moov', Buffer.concat([box('mvhd', mvhd), box('trak', Buffer.alloc(16))])),
    box('mdat', Buffer.alloc(mdat, 7)),
  ]);
}
