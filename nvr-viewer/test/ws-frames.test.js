import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFrameWatcher, clientTextFrame, serverFrame } from '../src/media/ws-frames.js';

const HEAD = 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n';

const watch = () => {
  const seen = [];
  const statuses = [];
  const feed = createFrameWatcher({ onStatus: (s) => statuses.push(s), onFrame: (op, len) => seen.push([op, len]) });
  return { feed, seen, statuses };
};

test('reads the upgrade answer, then each frame\'s type and length', () => {
  const { feed, seen, statuses } = watch();
  feed(Buffer.concat([Buffer.from(HEAD), serverFrame(1, Buffer.from('{"type":"mse"}')), serverFrame(2, Buffer.alloc(300))]));
  assert.deepEqual(statuses, [101]);
  assert.deepEqual(seen, [[1, 14], [2, 300]]);
});

test('frames split across chunks at any byte are still read whole', () => {
  const bytes = Buffer.concat([Buffer.from(HEAD), serverFrame(1, Buffer.from('hi')), serverFrame(2, Buffer.alloc(70_000)), serverFrame(2, Buffer.alloc(5))]);
  const { feed, seen, statuses } = watch();
  for (let i = 0; i < bytes.length; i += 7) feed(bytes.subarray(i, i + 7));
  assert.deepEqual(statuses, [101]);
  assert.deepEqual(seen, [[1, 2], [2, 70_000], [2, 5]]);
});

test('16-bit and 64-bit lengths and masked frames are understood', () => {
  const { feed, seen } = watch();
  feed(Buffer.from(HEAD));
  feed(serverFrame(2, Buffer.alloc(126)));
  feed(serverFrame(2, Buffer.alloc(65_536)));
  feed(clientTextFrame('{"type":"mse"}'));
  assert.deepEqual(seen, [[2, 126], [2, 65_536], [1, 14]]);
});

test('a refused upgrade reports its status and reads no frames', () => {
  const { feed, seen, statuses } = watch();
  feed(Buffer.from('HTTP/1.1 401 Unauthorized\r\n\r\n\x82\x01x'));
  assert.deepEqual(statuses, [401]);
  assert.deepEqual(seen, []);
});

test('an endless header without a blank line is given up on, not buffered for ever', () => {
  const { feed, statuses } = watch();
  feed(Buffer.alloc(20_000, 0x41));
  assert.deepEqual(statuses, [0]);
});

test('a client text frame is masked, as the protocol requires', () => {
  const frame = clientTextFrame('abc');
  assert.equal(frame[0], 0x81);
  assert.equal(frame[1] & 0x80, 0x80);
  const mask = frame.subarray(2, 6);
  const text = Buffer.from(frame.subarray(6).map((b, i) => b ^ mask[i % 4])).toString();
  assert.equal(text, 'abc');
});
