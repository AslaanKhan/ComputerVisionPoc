import { test } from 'node:test';
import assert from 'node:assert/strict';
import { box, fragment, fragments, initSegment } from './helpers/fmp4-samples.js';
import { firstBoxType, isInitSegment, readBoxes, readFragment, readInit } from '../public/js/replay/fmp4.js';
import { REPLAY_KEEP_SECS, createReplayBuffer } from '../public/js/replay/replay-buffer.js';
import { copyBytes, mimeFromMessage, tapPlayer } from '../public/js/replay/replay-tap.js';
import { TILE_MAX_BYTES, TOTAL_MAX_BYTES, keptText, tileBudget } from '../public/js/replay/tile-replays.js';
import { joinBytes } from '../public/js/replay/replay-mse.js';
import { localClockSecs, replayProgress } from '../public/js/replay/replay-overlay.js';

const MIME = 'video/mp4; codecs="avc1.640029"';
const u32 = (...values) => {
  const b = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => b.writeUInt32BE(v >>> 0, i * 4));
  return b;
};

/** An init segment with a sound track (id 1) and a video track (id 2) that say what they are. */
function twoTrackInit({ timescale = 90000 } = {}) {
  const trak = (id, handler, scale) => box('trak',
    box('tkhd', u32(0, 0, 0, id), Buffer.alloc(72)),
    box('mdia', box('mdhd', u32(0, 0, 0, scale, 0, 0)), box('hdlr', u32(0, 0), Buffer.from(handler, 'latin1'), Buffer.alloc(12))));
  return Buffer.concat([box('ftyp', Buffer.from('iso5\0\0\x02\0', 'latin1')), box('moov', trak(1, 'soun', 48000), trak(2, 'vide', timescale))]);
}

/** A fragment of `trackId` whose sample flags are in the trun (first-sample flags), not the tfhd. */
function trunFragment({ trackId = 2, time = 0, key = false, bytes = 50 } = {}) {
  const tfhd = box('tfhd', u32(0x020000, trackId));
  const tfdt = box('tfdt', u32(0x01000000), Buffer.alloc(8));
  tfdt.writeBigUInt64BE(BigInt(time), 12);
  const trun = box('trun', u32(0x000005, 1, 0, key ? 0x02000000 : 0x01010000));
  return Buffer.concat([box('moof', box('mfhd', u32(0, 1)), box('traf', tfhd, tfdt, trun)), box('mdat', Buffer.alloc(bytes))]);
}

/** Pushes `secs` seconds of a 25 fps stream at `kbps`, a keyframe every second. */
function feed(buffer, { secs, kbps = 512, maxBytes = TILE_MAX_BYTES, from = 0 }) {
  const perFrame = Math.round((kbps * 1000) / 8 / 25);
  for (let i = from * 25; i < (from + secs) * 25; i += 1) {
    buffer.push(fragment({ seq: i + 1, time: i * 3600, key: i % 25 === 0, bytes: perFrame }), { maxBytes });
  }
}

test('fmp4: boxes, init info and fragment info (go2rtc shape)', () => {
  const init = initSegment();
  assert.deepEqual(readBoxes(init).map((b) => b.type), ['ftyp', 'moov']);
  assert.equal(isInitSegment(init), true);
  assert.equal(firstBoxType(fragment()), 'moof');
  assert.equal(isInitSegment(fragment()), false);
  const info = readInit(init);
  assert.deepEqual(info, { videoTrackId: null, timescale: 90000 });
  assert.deepEqual(readFragment(fragment({ time: 90000, key: true }), info), { hasVideo: true, time: 1, isKey: true });
  assert.equal(readFragment(fragment({ time: 0, key: false }), info).isKey, false);
});

test('fmp4: finds the video track by its handler, skips sound fragments, reads trun flags', () => {
  const info = readInit(twoTrackInit({ timescale: 1000 }));
  assert.deepEqual(info, { videoTrackId: 2, timescale: 1000 });
  assert.deepEqual(readFragment(trunFragment({ trackId: 1, time: 5000, key: true }), info), { hasVideo: false, time: null, isKey: false });
  assert.deepEqual(readFragment(trunFragment({ trackId: 2, time: 5000, key: true }), info), { hasVideo: true, time: 5, isKey: true });
  assert.equal(readFragment(trunFragment({ trackId: 2, time: 5000, key: false }), info).isKey, false);
});

test('fmp4: a cut-off box or junk is not read past its end', () => {
  const whole = fragment({ key: true });
  assert.deepEqual(readBoxes(whole.subarray(0, 20)), []);
  assert.equal(readInit(Buffer.from('not an mp4 at all')), null);
  assert.equal(readFragment(Buffer.alloc(4), { videoTrackId: null, timescale: 90000 }).hasVideo, false);
});

test('replay buffer: nothing plays before the init segment, the codecs and a keyframe', () => {
  const buffer = createReplayBuffer();
  buffer.push(fragment({ key: true }), { maxBytes: TILE_MAX_BYTES });
  assert.equal(buffer.snapshot(30), null);
  buffer.push(initSegment(), { maxBytes: TILE_MAX_BYTES });
  buffer.push(fragment({ time: 0, key: false }), { maxBytes: TILE_MAX_BYTES }); // no keyframe yet: dropped
  assert.equal(buffer.stats().bytes, initSegment().byteLength);
  feed(buffer, { secs: 5 });
  assert.equal(buffer.snapshot(30), null, 'no codecs from the player yet');
  buffer.setMime(MIME);
  const snap = buffer.snapshot(30);
  assert.equal(snap.mime, MIME);
  assert.equal(snap.short, true);
  assert.equal(snap.startAt, 0);
  assert.ok(Math.abs(snap.endAt - 4.96) < 1e-9);
});

test('replay buffer: keeps about a minute, from a keyframe, and a snapshot covers what was asked', () => {
  const buffer = createReplayBuffer();
  buffer.setMime(MIME);
  buffer.push(initSegment(), { maxBytes: TILE_MAX_BYTES });
  feed(buffer, { secs: 150 });
  const { seconds } = buffer.stats();
  assert.ok(seconds >= REPLAY_KEEP_SECS && seconds < REPLAY_KEEP_SECS + 1, `kept ${seconds} s`);
  const snap = buffer.snapshot(30);
  assert.equal(snap.short, false);
  assert.ok(Math.abs(snap.seconds - 30) < 1e-9);
  assert.ok(Math.abs(snap.endAt - snap.startAt - 30) < 1e-9);
  // The chunks start on a keyframe at or before the start.
  const first = readFragment(snap.chunks[0], readInit(snap.init));
  assert.equal(first.isKey, true);
  assert.ok(first.time <= snap.startAt);
  assert.equal(buffer.snapshot(60).short, false);
});

test('replay buffer: a byte budget drops the oldest groups; one group too big starts again', () => {
  const buffer = createReplayBuffer();
  buffer.setMime(MIME);
  buffer.push(initSegment(), { maxBytes: 200_000 });
  feed(buffer, { secs: 60, kbps: 512, maxBytes: 200_000 });
  assert.ok(buffer.stats().bytes <= 200_000);
  assert.ok(buffer.stats().seconds < 4, `kept ${buffer.stats().seconds} s`);
  feed(buffer, { secs: 2, kbps: 4000, maxBytes: 10_000, from: 60 });
  assert.equal(buffer.snapshot(30), null);
  assert.equal(buffer.stats().seconds, 0);
});

test('replay buffer: a new init segment or clear() starts again', () => {
  const buffer = createReplayBuffer();
  buffer.setMime(MIME);
  buffer.push(initSegment(), { maxBytes: TILE_MAX_BYTES });
  feed(buffer, { secs: 10 });
  buffer.push(initSegment(), { maxBytes: TILE_MAX_BYTES });
  assert.equal(buffer.stats().seconds, 0);
  feed(buffer, { secs: 3 });
  assert.ok(buffer.snapshot(30));
  buffer.clear();
  assert.deepEqual(buffer.stats(), { bytes: 0, seconds: 0 });
  assert.equal(buffer.snapshot(30), null);
});

test('replay memory: measured per tile at sub- and main-stream rates', () => {
  const rows = [512, 1024, 2048, 4096].map((kbps) => {
    const before = process.memoryUsage().arrayBuffers;
    const buffer = createReplayBuffer();
    buffer.setMime(MIME);
    buffer.push(initSegment(), { maxBytes: TILE_MAX_BYTES });
    feed(buffer, { secs: 90, kbps });
    const kept = buffer.stats();
    const expected = ((kbps * 1000) / 8) * kept.seconds;
    // What is kept is the stream itself (plus at most one keyframe group): no copies pile up.
    assert.ok(kept.bytes < Math.min(TILE_MAX_BYTES, expected * 1.1) + 1024, `${kbps} kbit/s: ${kept.bytes} bytes`);
    globalThis.gc?.();
    return { kbps, seconds: Math.round(kept.seconds), mb: +(kept.bytes / 2 ** 20).toFixed(2), heapMb: +((process.memoryUsage().arrayBuffers - before) / 2 ** 20).toFixed(1) };
  });
  // 4 Mbit/s hits the 24 MB tile cap; then the tile keeps less than a minute.
  assert.ok(rows[3].mb <= TILE_MAX_BYTES / 2 ** 20);
  assert.ok(rows[0].mb < 4.5);
});

test('replay budget: 24 MB a tile, 96 MB for the whole page', () => {
  assert.equal(tileBudget(0), TILE_MAX_BYTES);
  assert.equal(tileBudget(4), TILE_MAX_BYTES);
  assert.equal(tileBudget(16), TOTAL_MAX_BYTES / 16);
  assert.equal(keptText({ bytes: 3 * 1024 * 1024, seconds: 41.7 }), '41 s kept here (3.0 MB)');
});

test('tap: reads the codecs message, copies binary messages, ignores the rest', () => {
  assert.equal(mimeFromMessage(JSON.stringify({ type: 'mse', value: MIME })), MIME);
  assert.equal(mimeFromMessage(JSON.stringify({ type: 'webrtc/answer', value: 'v=0' })), '');
  assert.equal(mimeFromMessage('{not json'), '');
  const source = new Uint8Array([1, 2, 3]).buffer;
  const copy = copyBytes(source);
  assert.deepEqual([...copy], [1, 2, 3]);
  assert.notEqual(copy.buffer, source);
  assert.equal(copyBytes('text'), null);
  assert.equal(copyBytes(new Uint8Array(2)), null);
});

test('tap: follows the player\'s socket, also after it reconnects, and lets go', () => {
  const socket = () => new EventTarget();
  const message = (data) => Object.assign(new Event('message'), { data });
  const player = { ws: socket() };
  const seen = { mime: [], data: [], resets: 0 };
  const stop = tapPlayer(player, { onMime: (m) => seen.mime.push(m), onData: (d) => seen.data.push(d.length), onReset: () => { seen.resets += 1; } });
  const first = player.ws;
  first.dispatchEvent(message(JSON.stringify({ type: 'mse', value: MIME })));
  first.dispatchEvent(message(new Uint8Array(5).buffer));
  player.ws = null; // go2rtc's player on close
  const second = socket();
  player.ws = second; // and on reconnect
  first.dispatchEvent(message(new Uint8Array(7).buffer)); // the old socket is no longer heard
  second.dispatchEvent(message(new Uint8Array(9).buffer));
  assert.deepEqual(seen.mime, [MIME]);
  assert.deepEqual(seen.data, [5, 9]);
  assert.equal(seen.resets, 3);
  stop();
  second.dispatchEvent(message(new Uint8Array(3).buffer));
  assert.deepEqual(seen.data, [5, 9]);
  assert.equal(player.ws, second);
  player.ws = socket();
  assert.equal(seen.resets, 4, 'after stop, a new socket is not followed');
});

test('replay helpers: joined bytes, progress text, local clock', () => {
  assert.deepEqual([...joinBytes(new Uint8Array([1]), [new Uint8Array([2, 3]), new Uint8Array([4])])], [1, 2, 3, 4]);
  assert.equal(replayProgress(7.4, 30), '0:07 / 0:30');
  assert.equal(replayProgress(75, 60), '1:00 / 1:00');
  const now = Date.UTC(2026, 11, 22, 10, 0, 0);
  assert.equal(localClockSecs(now), Math.floor(now / 1000) - new Date(now).getTimezoneOffset() * 60);
});

test('tile replays: keep a tile\'s stream, keep following the same player, let go of a new page', async () => {
  const { createTileReplays } = await import('../public/js/replay/tile-replays.js');
  const replays = createTileReplays({ recorder: { play: async () => ({}), stop: async () => ({}) } });
  const message = (data) => Object.assign(new Event('message'), { data });
  const player = { ws: new EventTarget() };
  const frame = { contentDocument: { querySelector: () => player } };
  const tile = { isConnected: true };
  replays.tap(tile, frame);
  const ws = player.ws;
  ws.dispatchEvent(message(JSON.stringify({ type: 'mse', value: MIME })));
  ws.dispatchEvent(message(Uint8Array.from(initSegment()).buffer));
  for (let i = 0; i < 50; i += 1) ws.dispatchEvent(message(Uint8Array.from(fragment({ seq: i + 1, time: i * 3600, key: i % 25 === 0 })).buffer));
  assert.ok(replays.stats(tile).seconds > 1.9);
  replays.tap(tile, frame); // the "load" event after the early look: same player, nothing lost
  assert.ok(replays.stats(tile).seconds > 1.9);
  replays.tap(tile, { contentDocument: { querySelector: () => null } }); // paused: about:blank
  assert.deepEqual(replays.stats(tile), { bytes: 0, seconds: 0 });
});
