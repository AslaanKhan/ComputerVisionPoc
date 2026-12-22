// T2.3 wired into the app: with NVR_APP_TRUST_PROXY on, a request needs the proxy's secret (this
// computer itself excepted, for the healthcheck); off, everything is as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../src/app.js';
import { CONFIG } from '../src/config.js';

const SECRET = 'a-shared-secret-of-32-characters';
const store = { get: () => null, list: () => [] };
const media = { status: () => ({ running: false }), target: () => null };
const logger = { info: () => {}, warn: () => {}, error: () => {} };

async function startApp(t, proxy) {
  const server = createApp({ store, service: { forget() {} }, media, publicDir: CONFIG.publicDir, logger, ...(proxy ? { proxyTrust: proxy } : {}) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  return `http://127.0.0.1:${server.address().port}`;
}

const getNvrs = async (base, headers = {}) => {
  const res = await fetch(`${base}/api/nvrs`, { headers });
  return { status: res.status, body: await res.json() };
};

/** A WebSocket upgrade; answers the status the server gave (101 is never reached here: no go2rtc). */
function upgradeStatus(base, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}/media/api/ws?src=nvr_ab12cd34_101`, {
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers },
    });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(101); });
    req.on('error', reject);
    req.end();
  });
}

test('with proxy trust off (no config) the secret header changes nothing', async (t) => {
  const base = await startApp(t);
  assert.equal((await getNvrs(base)).status, 200);
  assert.equal((await getNvrs(base, { 'X-Nvr-Proxy-Secret': 'whatever' })).status, 200);
});

test('with proxy trust on: the right secret passes, a wrong one is refused, and this computer may come in without one', async (t) => {
  // Arrange
  const base = await startApp(t, { trustProxy: true, secret: SECRET });

  // Act
  const right = await getNvrs(base, { 'X-Nvr-Proxy-Secret': SECRET, 'X-Forwarded-For': '203.0.113.9' });
  const wrong = await getNvrs(base, { 'X-Nvr-Proxy-Secret': 'not-the-secret' });
  const local = await getNvrs(base);

  // Assert
  assert.equal(right.status, 200);
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.code, 'PROXY_REQUIRED');
  assert.equal(JSON.stringify(wrong.body).includes(SECRET), false);
  assert.equal(local.status, 200, 'the healthcheck runs inside the container');
});

test('with proxy trust on, a WebSocket upgrade with a wrong secret is refused', async (t) => {
  const base = await startApp(t, { trustProxy: true, secret: SECRET });
  assert.equal(await upgradeStatus(base, { 'X-Nvr-Proxy-Secret': 'not-the-secret' }), 403);
});

test('the app refuses to start with proxy trust on and no usable secret', () => {
  assert.throws(() => createApp({ store, service: {}, media, publicDir: CONFIG.publicDir, logger, proxyTrust: { trustProxy: true, secret: '' } }),
    /NVR_APP_PROXY_SECRET/);
});
