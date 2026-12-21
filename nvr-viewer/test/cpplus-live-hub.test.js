import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createLiveHub } from '../src/cpplus/live-hub.js';

const quiet = { info() {}, warn() {}, error() {} };

/** A fake upstream: the test emits packets on it; stop() ends it like a real one. */
function fakeUpstream() {
  const up = new EventEmitter();
  up.stops = 0;
  up.closed = false;
  up.stop = () => { up.stops += 1; if (!up.closed) { up.closed = true; up.emit('close'); } };
  up.packet = (frameNo, keyframe = false) => up.emit('packet', { frameNo, keyframe, video: true, dhav: Buffer.alloc(10) });
  return up;
}

const tick = () => new Promise((r) => setImmediate(r));

function reader() {
  const r = { frames: [], ended: null, onPacket: (p) => r.frames.push(p.frameNo), onEnd: (err) => { r.ended = err ?? true; } };
  return r;
}

test('two readers of one stream share a single upstream', async () => {
  // Arrange
  const hub = createLiveHub({ logger: quiet });
  const up = fakeUpstream();
  let opens = 0;
  const open = async () => { opens += 1; return up; };
  const a = reader();
  const b = reader();
  // Act
  hub.join('nvr:101', open, a);
  hub.join('nvr:101', open, b);
  await tick();
  up.packet(1, true);
  up.packet(2);
  // Assert
  assert.equal(opens, 1);
  assert.deepEqual(a.frames, [1, 2]);
  assert.deepEqual(b.frames, [1, 2]);
  hub.stop();
});

test('a reader starts at a keyframe, and a late reader gets the current group of pictures first', async () => {
  const hub = createLiveHub({ logger: quiet });
  const up = fakeUpstream();
  const first = reader();
  hub.join('k', async () => up, first);
  await tick();
  up.packet(1); // before any keyframe: nobody can decode it
  up.packet(2, true);
  up.packet(3);
  const late = reader();
  hub.join('k', async () => up, late);
  up.packet(4);
  assert.deepEqual(first.frames, [2, 3, 4]);
  assert.deepEqual(late.frames, [2, 3, 4]);
  up.packet(5, true);
  const later = reader();
  hub.join('k', async () => up, later);
  assert.deepEqual(later.frames, [5], 'a new keyframe starts a new group');
  hub.stop();
});

test('an oversized group of pictures is dropped and readers wait for the next keyframe', async () => {
  const hub = createLiveHub({ logger: quiet, maxGopBytes: 25 });
  const up = fakeUpstream();
  hub.join('k', async () => up, reader());
  await tick();
  up.packet(1, true); up.packet(2); up.packet(3); // 30 bytes > 25
  const late = reader();
  hub.join('k', async () => up, late);
  up.packet(4);
  up.packet(5, true);
  assert.deepEqual(late.frames, [5]);
  hub.stop();
});

test('the upstream stops a while after the last reader leaves, and a quick return reuses it', async () => {
  const hub = createLiveHub({ logger: quiet, idleMs: 40 });
  const up = fakeUpstream();
  let opens = 0;
  const open = async () => { opens += 1; return up; };
  const leave1 = hub.join('k', open, reader());
  await tick();
  leave1();
  await new Promise((r) => setTimeout(r, 10));
  const leave2 = hub.join('k', open, reader());
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(up.stops, 0, 'a reader came back in time');
  assert.equal(opens, 1);
  leave2();
  leave2(); // leaving twice is harmless
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(up.stops, 1);
  assert.deepEqual(hub.status(), []);
});

test('a stream that fails to start ends its readers, and the next join tries again', async () => {
  const hub = createLiveHub({ logger: quiet });
  const r = reader();
  hub.join('k', async () => { throw new Error('refused'); }, r);
  await tick();
  assert.equal(r.ended.message, 'refused');
  const up = fakeUpstream();
  const again = reader();
  hub.join('k', async () => up, again);
  await tick();
  up.packet(1, true);
  assert.deepEqual(again.frames, [1]);
  hub.stop();
});

test('an upstream that ends by itself ends every reader and is forgotten', async () => {
  const hub = createLiveHub({ logger: quiet });
  const up = fakeUpstream();
  const a = reader();
  const b = reader();
  hub.join('k', async () => up, a);
  hub.join('k', async () => up, b);
  await tick();
  up.closed = true;
  up.emit('close', new Error('recorder closed'));
  assert.equal(a.ended.message, 'recorder closed');
  assert.equal(b.ended.message, 'recorder closed');
  assert.deepEqual(hub.status(), []);
});

test('an upstream that opens after everyone stopped is stopped at once', async () => {
  const hub = createLiveHub({ logger: quiet });
  const up = fakeUpstream();
  let release;
  hub.join('k', () => new Promise((r) => { release = () => r(up); }), reader());
  hub.stop();
  release();
  await tick();
  assert.equal(up.stops, 1);
});

test('a reader that throws does not break the others', async () => {
  const hub = createLiveHub({ logger: quiet });
  const up = fakeUpstream();
  hub.join('k', async () => up, { onPacket: () => { throw new Error('boom'); }, onEnd() {} });
  const good = reader();
  hub.join('k', async () => up, good);
  await tick();
  up.packet(1, true);
  assert.deepEqual(good.frames, [1]);
  hub.stop();
});
