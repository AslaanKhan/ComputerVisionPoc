// T2.3: the client's address, and the proxy trust that decides where it comes from (spec §10.6
// "Proxy", §2.4; closes security-review MEDIUM-1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientIp, lastForwardedHop, plainAddress } from '../src/web/client-ip.js';
import { createProxyGuard, readProxySettings, PROXY_SECRET_HEADER } from '../src/web/guard.js';
import { createRequestContexts } from '../src/web/context.js';

const SECRET = 'a-shared-secret-of-32-characters';
const reqFrom = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });

test('plainAddress drops the IPv4-mapped IPv6 prefix and nothing else', () => {
  assert.equal(plainAddress('::ffff:10.0.0.5'), '10.0.0.5');
  assert.equal(plainAddress('::1'), '::1');
  assert.equal(plainAddress('2001:db8::1'), '2001:db8::1');
  assert.equal(plainAddress(undefined), '');
});

test('lastForwardedHop is the entry the proxy added last; garbage gives none', () => {
  assert.equal(lastForwardedHop('198.51.100.7'), '198.51.100.7');
  assert.equal(lastForwardedHop('1.1.1.1, 10.9.8.7,  203.0.113.9 '), '203.0.113.9', 'a client may forge the earlier entries');
  assert.equal(lastForwardedHop('2001:db8::5'), '2001:db8::5');
  assert.equal(lastForwardedHop('203.0.113.9, not-an-ip'), '');
  assert.equal(lastForwardedHop(undefined), '');
  assert.equal(lastForwardedHop(['1.1.1.1', '203.0.113.9']), '203.0.113.9');
});

test('clientIp: the socket address unless the request came through the trusted proxy', () => {
  const req = reqFrom('::ffff:172.18.0.3', { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' });
  assert.equal(clientIp(req), '172.18.0.3', 'not trusted: X-Forwarded-For is ignored');
  assert.equal(clientIp(req, { trusted: true }), '203.0.113.9');
  assert.equal(clientIp(reqFrom('172.18.0.3', { 'x-forwarded-for': 'junk' }), { trusted: true }), '172.18.0.3');
});

test('proxy trust off (the default): every request passes as today and none is trusted', () => {
  const guard = createProxyGuard();
  const req = reqFrom('172.18.0.9', { [PROXY_SECRET_HEADER]: 'anything', 'x-forwarded-for': '6.6.6.6' });
  assert.equal(guard.check(req), null);
  assert.equal(guard.isTrusted(req), false);
});

test('proxy trust on: only the right secret passes from the network, and it makes the request trusted', () => {
  // Arrange
  const guard = createProxyGuard({ trustProxy: true, secret: SECRET });

  // Act
  const right = reqFrom('172.18.0.2', { [PROXY_SECRET_HEADER]: SECRET });
  const wrong = reqFrom('172.18.0.2', { [PROXY_SECRET_HEADER]: `${SECRET}x` });
  const missing = reqFrom('172.18.0.4');
  const doubled = reqFrom('172.18.0.2', { [PROXY_SECRET_HEADER]: [SECRET, SECRET] });

  // Assert
  assert.equal(guard.check(right), null);
  assert.equal(guard.isTrusted(right), true);
  for (const req of [wrong, missing, doubled]) {
    assert.deepEqual(guard.check(req)?.status, 403);
    assert.equal(guard.check(req).code, 'PROXY_REQUIRED');
    assert.equal(guard.isTrusted(req), false);
  }
});

test('proxy trust on: this computer itself may come in without the secret (healthcheck), untrusted', () => {
  const guard = createProxyGuard({ trustProxy: true, secret: SECRET });
  for (const addr of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    const req = reqFrom(addr, { 'x-forwarded-for': '6.6.6.6' });
    assert.equal(guard.check(req), null, addr);
    assert.equal(guard.isTrusted(req), false, addr);
  }
  assert.equal(guard.check(reqFrom('127.0.0.1', { [PROXY_SECRET_HEADER]: 'wrong' })).code, 'PROXY_REQUIRED',
    'a wrong secret is refused even from here');
});

test('proxy trust on without a usable secret is refused at start, without showing the secret', () => {
  assert.throws(() => createProxyGuard({ trustProxy: true, secret: '' }), /NVR_APP_PROXY_SECRET/);
  assert.throws(() => createProxyGuard({ trustProxy: true, secret: 'short-secret' }), (err) => !err.message.includes('short-secret'));
});

test('readProxySettings: off by default; the secret from a *_FILE or the environment, never read when off', () => {
  // Arrange
  const reads = [];
  const readFile = (file) => { reads.push(file); return `${SECRET}\n`; };

  // Act / Assert
  assert.deepEqual(readProxySettings({}, readFile), { trustProxy: false, secret: '', strict: false });
  assert.deepEqual(readProxySettings({ NVR_APP_PROXY_SECRET_FILE: '/run/secrets/proxy_secret' }, readFile), { trustProxy: false, secret: '', strict: false });
  assert.deepEqual(reads, [], 'the file is not read while trust is off');
  assert.deepEqual(readProxySettings({ NVR_APP_TRUST_PROXY: '1', NVR_APP_PROXY_SECRET_FILE: '/run/secrets/proxy_secret' }, readFile),
    { trustProxy: true, secret: SECRET, strict: false });
  assert.deepEqual(readProxySettings({ NVR_APP_TRUST_PROXY: '1', NVR_APP_PROXY_SECRET: ` ${SECRET} ` }, readFile), { trustProxy: true, secret: SECRET, strict: false });
});

test('readProxySettings: trust on without a usable secret stops the start at once', () => {
  assert.throws(() => readProxySettings({ NVR_APP_TRUST_PROXY: '1' }), /NVR_APP_PROXY_SECRET/);
  assert.throws(() => readProxySettings({ NVR_APP_TRUST_PROXY: '1', NVR_APP_PROXY_SECRET: 'short' }), (err) => !err.message.includes('short'));
  assert.throws(() => readProxySettings({ NVR_APP_TRUST_PROXY: '1', NVR_APP_PROXY_SECRET_FILE: '/x' }, () => '\n'), /NVR_APP_PROXY_SECRET/);
});

test('readProxySettings: an unreadable secret file stops the start without its content or path details', () => {
  const readFile = () => { throw Object.assign(new Error(`EACCES ${SECRET}`), { code: 'EACCES' }); };
  assert.throws(() => readProxySettings({ NVR_APP_TRUST_PROXY: '1', NVR_APP_PROXY_SECRET_FILE: '/x' }, readFile),
    (err) => /NVR_APP_PROXY_SECRET_FILE/.test(err.message) && /EACCES/.test(err.message) && !err.message.includes(SECRET));
});

test('the request context takes its address from the given ipOf', () => {
  const contexts = createRequestContexts({ ipOf: () => '203.0.113.9' });
  assert.equal(contexts.forRequest(reqFrom('172.18.0.2')).ip, '203.0.113.9');
  assert.equal(createRequestContexts().forRequest(reqFrom('::ffff:10.1.2.3')).ip, '10.1.2.3', 'the socket address by default');
});
