import { test } from 'node:test';
import assert from 'node:assert/strict';
import { explainPlayerError } from '../public/js/live-player.js';

test('explains a read timeout as a channel with no live camera', () => {
  const text = explainPlayerError('streams: read tcp 192.168.1.29:53549->192.168.1.5:554: i/o timeout');
  assert.match(text, /no video/i);
  assert.match(text, /switched off or not connected/i);
});

test('explains a dial failure as the RTSP port being unreachable', () => {
  assert.match(explainPlayerError('streams: dial tcp 192.168.1.5:554: i/o timeout'), /video port/);
  assert.match(explainPlayerError('streams: dial tcp 10.0.0.2:554: connectex: connection refused'), /video port/);
});

test('explains a refused login', () => {
  assert.match(explainPlayerError('streams: wrong user/pass'), /password/);
  assert.match(explainPlayerError('RTSP/1.0 401 Unauthorized'), /password/);
});

test('explains a codec the browser cannot play', () => {
  assert.match(explainPlayerError('streams: codecs not matched: video:H265'), /video format/);
});

test('passes an unknown message through without the internal prefix', () => {
  assert.equal(explainPlayerError('streams: something odd'), 'something odd.');
});

test('falls back to a generic text for an empty message', () => {
  assert.match(explainPlayerError(''), /no video/i);
  assert.match(explainPlayerError(undefined), /no video/i);
});

test('explains a recorder that already sends its most videos', () => {
  const text = explainPlayerError('streams: exec/pipe: EOF Server returned 503 Service Unavailable');
  assert.match(text, /already sending as many videos as it can; close one to watch another/);
});
