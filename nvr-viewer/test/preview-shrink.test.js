import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createShrinker, jpegWidth, PREVIEW_WIDTH } from '../src/previews/shrink.js';

/** A JPEG header with a SOF0 frame of the given size (enough for jpegWidth). */
const jpegOf = (width, height, extra = 10) => {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 3]);
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0, 0]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.alloc(extra), Buffer.from([0xff, 0xd9])]);
};

/** A spawn stand-in: answers every run with `out`, or fails to start when `missing`. */
const fakeSpawn = ({ out = jpegOf(320, 180), missing = false } = {}) => {
  const runs = [];
  const spawn = (bin, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = () => {};
    const input = [];
    child.stdin = { on() {}, end: (data) => { input.push(data); } };
    runs.push({ bin, args, input });
    setImmediate(() => {
      if (missing) { child.emit('error', Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' })); return; }
      child.stdout.emit('data', out);
      child.emit('close', 0);
    });
    return child;
  };
  return { spawn, runs };
};

test('reads a JPEG\'s width from its frame header', () => {
  assert.equal(jpegWidth(jpegOf(704, 576)), 704);
  assert.equal(jpegWidth(Buffer.from('nope')), null);
});

test('a big picture is made 320 px wide with ffmpeg', async () => {
  const fake = fakeSpawn();
  const shrink = createShrinker({ ffmpegBin: 'ffmpeg', spawn: fake.spawn });
  const out = await shrink(jpegOf(1920, 1080, 5000));
  assert.equal(jpegWidth(out), 320);
  assert.equal(fake.runs.length, 1);
  assert.ok(fake.runs[0].args.join(' ').includes(`scale=${PREVIEW_WIDTH}:-2`));
});

test('a picture already small is kept as it is, without ffmpeg', async () => {
  const fake = fakeSpawn();
  const shrink = createShrinker({ ffmpegBin: 'ffmpeg', spawn: fake.spawn });
  const small = jpegOf(352, 288);
  assert.equal(await shrink(small), small);
  assert.equal(fake.runs.length, 0);
});

test('without ffmpeg the picture is kept as it is, and ffmpeg is not tried again', async () => {
  const fake = fakeSpawn({ missing: true });
  const shrink = createShrinker({ ffmpegBin: 'ffmpeg', spawn: fake.spawn });
  const big = jpegOf(1280, 720);
  assert.equal(await shrink(big), big);
  assert.equal(await shrink(big), big);
  assert.equal(fake.runs.length, 1);
});

test('a broken answer from ffmpeg keeps the original picture', async () => {
  const fake = fakeSpawn({ out: Buffer.from('garbage') });
  const shrink = createShrinker({ ffmpegBin: 'ffmpeg', spawn: fake.spawn });
  const big = jpegOf(1280, 720);
  assert.equal(await shrink(big), big);
});
