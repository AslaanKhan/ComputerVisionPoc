import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CPPLUS_MAX_STREAMS, readCpplusMaxStreams } from '../src/config.js';
import { DEFAULT_MAX_STREAMS } from '../src/cpplus/live-video.js';

test('the CP Plus stream limit is read from the environment, with a safe default', () => {
  assert.equal(DEFAULT_CPPLUS_MAX_STREAMS, DEFAULT_MAX_STREAMS);
  assert.equal(readCpplusMaxStreams(undefined), DEFAULT_CPPLUS_MAX_STREAMS);
  assert.equal(readCpplusMaxStreams(''), DEFAULT_CPPLUS_MAX_STREAMS);
  assert.equal(readCpplusMaxStreams('3'), 3);
  assert.equal(readCpplusMaxStreams(' 1 '), 1);
  for (const bad of ['0', '17', '-1', '2.5', 'two', '1e1']) assert.equal(readCpplusMaxStreams(bad), DEFAULT_CPPLUS_MAX_STREAMS, bad);
});

test('the encrypted Auto Connect sub-link is on unless NVR_APP_CPPLUS_SUBLINK_TLS is "0"', async () => {
  const { readSubLinkTls } = await import('../src/config.js');
  assert.equal(readSubLinkTls(undefined), true);
  assert.equal(readSubLinkTls(''), true);
  assert.equal(readSubLinkTls('1'), true);
  assert.equal(readSubLinkTls('0'), false);
  assert.equal(readSubLinkTls(' 0 '), false);
  assert.equal(readSubLinkTls('yes'), true, 'anything but "0" keeps encryption on');
});
