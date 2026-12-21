import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostOfHeader, isLoopbackHost } from '../public/js/loopback.js';
import { isLoopbackHost as deepLinkLoopback } from '../public/js/deep-link.js';

const LOOPBACK = ['localhost', 'LocalHost', '127.0.0.1', '127.1.2.3', '127.255.255.255', '::1', '[::1]'];
const NOT_LOOPBACK = [
  '', 'test8.logimeter.com', '192.168.1.5', '10.0.0.2', '128.0.0.1', '127.0.0.256', '127.0.0', '127.0.0.1.evil.com',
  'localhost.evil.com', 'mylocalhost', '::2', '[::1', '0.0.0.0', null, undefined, 42,
];

test('isLoopbackHost: the one shared check for addresses only this computer can open', () => {
  LOOPBACK.forEach((h) => assert.equal(isLoopbackHost(h), true, h));
  NOT_LOOPBACK.forEach((h) => assert.equal(isLoopbackHost(h), false, String(h)));
});

test('deep-link.js uses the same check (no copy with other rules)', () => {
  assert.equal(deepLinkLoopback, isLoopbackHost);
});

test('hostOfHeader takes the host name out of a Host header, port and brackets included', () => {
  assert.equal(hostOfHeader('127.0.0.1:8795'), '127.0.0.1');
  assert.equal(hostOfHeader('localhost'), 'localhost');
  assert.equal(hostOfHeader('[::1]:8795'), '[::1]');
  assert.equal(hostOfHeader('test8.logimeter.com'), 'test8.logimeter.com');
  assert.equal(hostOfHeader(''), '');
  assert.equal(hostOfHeader(undefined), '');
  assert.equal(hostOfHeader('bad host/x'), '');
});
