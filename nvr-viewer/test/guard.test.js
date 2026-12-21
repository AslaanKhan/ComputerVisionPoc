import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkRequest, isAllowedHost, isSameOrigin, isUpgradeAllowed } from '../src/web/guard.js';

const req = (method, headers) => ({ method, headers: { host: '127.0.0.1:8787', ...headers } });

test('accepts IPs, localhost and configured names; rejects other names (DNS rebinding)', () => {
  for (const h of ['127.0.0.1:8787', 'localhost:8787', '[::1]:8787', '192.168.4.75:8787', 'LOCALHOST']) {
    assert.ok(isAllowedHost(h), h);
  }
  assert.equal(isAllowedHost('evil.example:8787'), false);
  assert.equal(isAllowedHost(undefined), false);
  assert.equal(isAllowedHost('bad host'), false);
  assert.ok(isAllowedHost('nvr-pc.lan:8787', ['nvr-pc.lan']));
});

test('same-origin check compares scheme-less host and port', () => {
  assert.ok(isSameOrigin(undefined, '127.0.0.1:8787'));
  assert.ok(isSameOrigin('http://127.0.0.1:8787', '127.0.0.1:8787'));
  assert.equal(isSameOrigin('http://127.0.0.1:9999', '127.0.0.1:8787'), false);
  assert.equal(isSameOrigin('https://evil.example', '127.0.0.1:8787'), false);
  assert.equal(isSameOrigin('null', '127.0.0.1:8787'), false);
  assert.equal(isSameOrigin('http://127.0.0.1:8787', undefined), false);
});

test('checkRequest blocks cross-site writes and non-JSON bodies', () => {
  assert.equal(checkRequest(req('GET', {})), null);
  assert.equal(checkRequest(req('GET', { host: 'evil.example' })).code, 'HOST_NOT_ALLOWED');
  assert.equal(checkRequest(req('POST', { origin: 'https://evil.example', 'content-type': 'application/json' })).code, 'CROSS_ORIGIN');
  assert.equal(checkRequest(req('DELETE', { 'sec-fetch-site': 'cross-site' })).code, 'CROSS_ORIGIN');
  assert.equal(checkRequest(req('POST', { 'content-type': 'text/plain' })).code, 'UNSUPPORTED_MEDIA_TYPE');
  assert.equal(checkRequest(req('POST', { origin: 'http://127.0.0.1:8787', 'content-type': 'application/json; charset=utf-8' })), null);
  assert.equal(checkRequest(req('DELETE', {})), null);
});

test('WebSocket upgrades need an allowed host and a same-origin page', () => {
  assert.ok(isUpgradeAllowed(req('GET', { origin: 'http://127.0.0.1:8787' })));
  assert.equal(isUpgradeAllowed(req('GET', { origin: 'https://evil.example' })), false);
  assert.equal(isUpgradeAllowed(req('GET', { host: 'evil.example' })), false);
});
