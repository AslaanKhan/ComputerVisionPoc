import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tileMode } from '../public/js/wall.js';

const running = { running: true };
const stopped = { running: false };

test('a tile plays live only when the media server runs and the stream can play', () => {
  assert.equal(tileMode(running, { live: true }), 'live');
  assert.equal(tileMode(running, { live: false }), 'snapshot');
  assert.equal(tileMode(stopped, { live: true }), 'snapshot');
});

test('streams from older servers (no live flag) follow the media server', () => {
  assert.equal(tileMode(running, {}), 'live');
  assert.equal(tileMode(running, null), 'snapshot');
});
