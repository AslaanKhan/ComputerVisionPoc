// The pieces of an evidence pack that work on files: fingerprints, the MP4 length and the zip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { digestBuffer, digestFile } from '../src/evidence/file-digest.js';
import { mp4DurationSecs } from '../src/evidence/mp4-duration.js';
import { ZipTooLargeError, checkZip, dosDateTime, writeZip } from '../src/evidence/zip.js';
import { readZip, tinyMp4 } from './helpers/zip-reader.js';

const tempDir = () => mkdtemp(path.join(tmpdir(), 'nvr-evidence-files-'));

test('a file and a buffer give the same SHA-256, CRC-32 and size', async () => {
  // Arrange
  const dir = await tempDir();
  const data = Buffer.from('the same bytes, twice'.repeat(5000));
  await writeFile(path.join(dir, 'a.bin'), data);

  // Act
  const fromFile = await digestFile(path.join(dir, 'a.bin'));
  const fromBuffer = digestBuffer(data);

  // Assert
  assert.deepEqual(fromFile, fromBuffer);
  assert.equal(fromFile.sha256, createHash('sha256').update(data).digest('hex'));
  assert.equal(fromFile.size, data.length);
});

test('the MP4 length is read from its movie header (both header versions)', async () => {
  const dir = await tempDir();
  await writeFile(path.join(dir, 'v0.mp4'), tinyMp4({ timescale: 1000, duration: 61_500 }));
  await writeFile(path.join(dir, 'v1.mp4'), tinyMp4({ timescale: 90_000, duration: 90_000 * 300, version: 1 }));
  assert.equal(await mp4DurationSecs(path.join(dir, 'v0.mp4')), 61.5);
  assert.equal(await mp4DurationSecs(path.join(dir, 'v1.mp4')), 300);
});

test('a file that is not an MP4, or is missing, has no length rather than an error', async () => {
  const dir = await tempDir();
  await writeFile(path.join(dir, 'junk.mp4'), Buffer.alloc(2048, 1));
  await writeFile(path.join(dir, 'short.mp4'), Buffer.from([0, 0, 0, 40, 0x6d, 0x6f, 0x6f, 0x76]));
  assert.equal(await mp4DurationSecs(path.join(dir, 'junk.mp4')), null);
  assert.equal(await mp4DurationSecs(path.join(dir, 'short.mp4')), null);
  assert.equal(await mp4DurationSecs(path.join(dir, 'missing.mp4')), null);
});

test('a zip of a file and a text reads back byte for byte, with matching CRCs', async () => {
  // Arrange
  const dir = await tempDir();
  const video = Buffer.alloc(300_000, 9);
  await writeFile(path.join(dir, 'clip.mp4'), video);
  const note = Buffer.from('hello\n');
  const v = digestBuffer(video);
  const n = digestBuffer(note);

  // Act
  const size = await writeZip(path.join(dir, 'out.zip'), [
    { name: 'camera3-original.mp4', path: path.join(dir, 'clip.mp4'), size: v.size, crc32: v.crc32 },
    { name: 'SHA256SUMS.txt', data: note, size: n.size, crc32: n.crc32 },
  ], { date: new Date(2026, 11, 22, 10, 30, 14) });

  // Assert
  const zip = await readFile(path.join(dir, 'out.zip'));
  assert.equal(zip.length, size);
  const files = readZip(zip);
  assert.deepEqual([...files.keys()], ['camera3-original.mp4', 'SHA256SUMS.txt']);
  assert.ok(files.get('camera3-original.mp4').equals(video));
  assert.equal(files.get('SHA256SUMS.txt').toString(), 'hello\n');
});

test('zip entry names must be plain file names, once each', () => {
  const entry = (name) => ({ name, size: 1, crc32: 0, data: Buffer.from('x') });
  for (const bad of ['../evil.txt', 'a/b.txt', 'C:\\x.txt', '', '.hidden', 'a b.txt']) {
    assert.throws(() => checkZip([entry(bad)]), /usable file name/, bad);
  }
  assert.throws(() => checkZip([entry('a.txt'), entry('a.txt')]), /usable file name/);
  assert.throws(() => checkZip([]), /between 1 and 1000/);
});

test('a zip over 4 GB is refused with plain words', () => {
  assert.throws(() => checkZip([{ name: 'big.mp4', size: 0xffffffff, crc32: 0 }]), ZipTooLargeError);
});

test('zip times are MS-DOS local times', () => {
  const t = dosDateTime(new Date(2026, 11, 22, 10, 30, 15));
  assert.equal(t.time, (10 << 11) | (30 << 5) | 7);
  assert.equal(t.date, ((2026 - 1980) << 9) | (12 << 5) | 22);
});
