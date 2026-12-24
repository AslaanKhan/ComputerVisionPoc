// Kept recordings: cutting a recorder's video into groups of pictures, and joining the parts it is
// taken in. Made-up video only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPsSplitter, packClock, startsKeyframe, ticksBetween } from '../src/kept/ps-scan.js';
import { createDhavSplitter } from '../src/kept/dhav-split.js';
import { FIRST_PART_SECS, NOTHING_RECORDED, PART_SECS, takeParts } from '../src/kept/parts.js';
import { createClockBook, gatewayOrigin, NOT_SENT } from '../src/kept/origins.js';
import { packDate } from '../src/cpplus/retime.js';
import { IsapiError } from '../src/isapi/client.js';
import { T0, madeUpOrigin, packHeader, recording } from './helpers/kept-recorder.js';

const HZ = 90_000;

test('a pack header\'s clock is read whole, also near its wrap', () => {
  for (const ticks of [0, 1, 0x1fff, 123_456_789, 2 ** 31 + 5, 2 ** 33 - 1]) assert.equal(packClock(packHeader(ticks), 0), ticks);
  assert.equal(ticksBetween(2 ** 33 - 90, 90), 180);
  assert.equal(ticksBetween(90, 2 ** 33 - 90), -180);
});

test('keyframes are told from other pictures, H.264 and H.265', () => {
  const nal = (...bytes) => Buffer.from([0, 0, 0, 1, ...bytes, 0, 0, 0]);
  assert.equal(startsKeyframe(nal(0x67, 0x64)), true);
  assert.equal(startsKeyframe(nal(0x65, 0x88)), true);
  assert.equal(startsKeyframe(nal(0x61, 0x9a)), false);
  assert.equal(startsKeyframe(nal(0x40, 0x01)), true);
  assert.equal(startsKeyframe(nal(0x26, 0x01)), true);
  assert.equal(startsKeyframe(nal(0x02, 0x01)), false);
  assert.equal(startsKeyframe(Buffer.from([1, 2, 3, 4, 5, 6])), null);
});

for (const codec of ['h264', 'h265']) {
  test(`a ${codec} recording is cut at its keyframes whatever the pieces it comes in`, () => {
    const all = recording(T0, T0 + 11, { codec });
    for (const size of [1, 13, 500, all.length]) {
      const splitter = createPsSplitter();
      const groups = [];
      for (let i = 0; i < all.length; i += size) groups.push(...splitter.feed(all.subarray(i, i + size)));
      const last = splitter.rest();
      assert.deepEqual([...groups, last].map((g) => g.id / HZ), [0, 2, 4, 6, 8, 10], `pieces of ${size}`);
      assert.ok(Buffer.concat([...groups, last].map((g) => g.data)).equals(all), 'no byte is lost or repeated');
    }
  });
}

test('what comes before the first keyframe is dropped, and rubbish between packs is stepped over', () => {
  const splitter = createPsSplitter();
  const input = Buffer.concat([Buffer.from('rubbish'), recording(T0 + 1, T0 + 7)]);
  const groups = splitter.feed(input);
  assert.deepEqual(groups.map((g) => g.id / HZ), [2, 4]);
  assert.equal(splitter.rest().id / HZ, 6);
});

test('CP Plus packets are grouped by their own keyframe marks and clock', () => {
  const packet = (secs, ms, extra) => {
    const dhav = Buffer.alloc(32);
    dhav.write('DHAV');
    dhav.writeUInt32LE(packDate(secs) >>> 0, 16);
    dhav.writeUInt16LE(ms & 0xffff, 20);
    return { dhav, video: true, keyframe: false, ...extra };
  };
  const s = createDhavSplitter();
  assert.deepEqual(s.feed(packet(T0, 65_500)), []);
  assert.deepEqual(s.feed(packet(T0, 65_500 + 400, { keyframe: true })), []);
  assert.deepEqual(s.feed(packet(T0 + 1, 900, { video: false })), [], 'sound belongs to the open group');
  const [group] = s.feed(packet(T0 + 2, 2000, { keyframe: true }));
  assert.equal(group.id, T0 + 0.4, 'the share of the second, over the counter\'s wrap');
  assert.equal(group.data.length, 64);
  assert.equal(s.rest().id, T0 + 2);
});

/** Takes a whole recording and waits for its end. */
function takeAll(origin, from, to) {
  return new Promise((resolve) => {
    const groups = [];
    takeParts({ origin, from, to, onGroup: (g) => groups.push(g), onEnd: (err) => resolve({ groups, err }) });
  });
}
const bytesOf = (groups) => Buffer.concat(groups.map((g) => g.data));

test('parts join without a gap or a repeat, also over a file\'s end', async () => {
  const files = [{ from: T0, to: T0 + 301 }, { from: T0 + 302, to: T0 + 500 }];
  const { origin, asked } = madeUpOrigin({ files });
  const { groups, err } = await takeAll(origin, T0, T0 + 480);
  assert.equal(err, undefined);
  assert.equal(asked[0].end - asked[0].start, FIRST_PART_SECS);
  assert.equal(asked[1].end - asked[1].start, PART_SECS);
  const expected = Buffer.concat([recording(T0, T0 + 301), recording(T0 + 302, T0 + 480)]);
  assert.ok(bytesOf(groups).equals(expected), `${bytesOf(groups).length} of ${expected.length} bytes`);
  assert.ok(groups.every((g, i) => i === 0 || g.secs > groups[i - 1].secs));
});

test('the end of what is recorded ends it; nothing at all is said so', async () => {
  const files = [{ from: T0, to: T0 + 90 }];
  const done = await takeAll(madeUpOrigin({ files }).origin, T0 + 10, T0 + 4000);
  assert.equal(done.err, undefined);
  assert.ok(bytesOf(done.groups).equals(recording(T0 + 10, T0 + 90)));
  const none = await takeAll(madeUpOrigin({ files }).origin, T0 + 200, T0 + 4000);
  assert.equal(none.err.message, NOTHING_RECORDED);
});

test('a part that fails later keeps what came; the first one\'s failure is passed on', async () => {
  const files = [{ from: T0, to: T0 + 900 }];
  const later = await takeAll(madeUpOrigin({ files, fails: (n) => (n === 2 ? new IsapiError('UNREACHABLE') : null) }).origin, T0, T0 + 900);
  assert.equal(later.err, undefined);
  assert.ok(bytesOf(later.groups).equals(recording(T0, T0 + FIRST_PART_SECS)));
  const first = await takeAll(madeUpOrigin({ files, fails: () => new IsapiError('TIMEOUT') }).origin, T0, T0 + 900);
  assert.equal(first.err.code, 'TIMEOUT');
});

test('paused, it asks for no further part until it is resumed; stopped, it is silent', async () => {
  const { origin, asked, stops } = madeUpOrigin({ files: [{ from: T0, to: T0 + 9000 }] });
  let ended = 0;
  const taking = takeParts({ origin, from: T0, to: T0 + 9000, onGroup: () => undefined, onEnd: () => { ended += 1; } });
  taking.pause();
  await new Promise((r) => { setTimeout(r, 40); });
  assert.equal(asked.length, 1);
  taking.resume();
  await new Promise((r) => { setTimeout(r, 40); });
  assert.ok(asked.length > 1);
  taking.stop();
  assert.equal(stops(), 1);
  const before = asked.length;
  await new Promise((r) => { setTimeout(r, 40); });
  assert.equal(asked.length, before);
  assert.equal(ended, 0);
});

test('the clock book: parts of a recording keep one time line, and later asks make it truer', () => {
  const book = createClockBook();
  const truth = (secs) => ((secs - T0) * HZ + 5_000_000) % 2 ** 33;
  const one = book.forRecording();
  // Asked from T0+1, the first keyframe is T0+3: taken for T0+1 as long as nothing better is known.
  assert.equal(one(truth(T0 + 3), T0 + 1, true), T0 + 1);
  assert.equal(one(truth(T0 + 5), T0 + 1, false), T0 + 3);
  // Another camera, asked right before its keyframe: the clock is known better from here on.
  const two = book.forRecording();
  assert.equal(two(truth(T0 + 60), T0 + 60, true), T0 + 60);
  assert.equal(one(truth(T0 + 63), T0 + 61, true), T0 + 61, 'the first recording does not jump');
  assert.equal(book.forRecording()(truth(T0 + 3), T0 + 1, true), T0 + 3);
  // A restarted recorder's clock starts anew.
  assert.equal(book.forRecording()(77, T0 + 500, true), T0 + 500);
});

test('the gateway: quiet after the last byte is the end; no byte at all is an error', async () => {
  const urls = [];
  const body = (chunks) => ({ async* [Symbol.asyncIterator]() { yield* chunks; await new Promise(() => undefined); } });
  const answer = (chunks) => async (url) => { urls.push(url); return { ok: true, body: body(chunks) }; };
  const ask = (fetchImpl, opts) => new Promise((resolve) => {
    const got = [];
    const origin = gatewayOrigin({ urlFor: (a, b) => `${a}/${b}`, clocks: createClockBook(), fetchImpl, quietMs: 20, firstByteMs: 40, ...opts });
    origin.request({ start: T0, end: T0 + 60 }, { onInput: (b) => got.push(b), onEnd: (err) => resolve({ got, err }) });
  });
  const fine = await ask(answer([new Uint8Array([1, 2]), new Uint8Array([3])]));
  assert.equal(urls[0], '20261221T100000/20261221T100100');
  assert.deepEqual(Buffer.concat(fine.got), Buffer.from([1, 2, 3]));
  assert.equal(fine.err, undefined);
  assert.equal((await ask(answer([]))).err.message, NOT_SENT);
  assert.equal((await ask(async () => ({ ok: false, status: 504, body: null }))).err.code, 'UNREACHABLE');
  const thrown = await ask(async () => { throw new Error('connect http://gw/playback?token=secret'); });
  assert.equal(thrown.err.message, NOT_SENT, 'an error never carries the address (it holds the token)');
});
