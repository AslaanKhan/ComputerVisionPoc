import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { createStore } from '../src/store.js';
import { CONFIG } from '../src/config.js';

const AUTH = `Basic ${Buffer.from('u:p').toString('base64')}`;
const STREAM = 'nvr_0a1b2c3d_102';
let go2rtc; let app; let base; let port; let running = true; const seen = [];

/** A fake go2rtc that, like the real one, insists on its password. */
function startFakeGo2rtc() {
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.headers.authorization !== AUTH) { res.writeHead(401); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`file:${req.url}`);
  });
  server.on('upgrade', (req, socket) => {
    if (req.headers.authorization !== AUTH) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Path: ${req.url}\r\nX-Origin: ${req.headers.origin ?? '-'}\r\n\r\n`);
    socket.on('data', (d) => socket.write(d)); // echo
    socket.on('end', () => socket.end()); // like go2rtc: close when the proxy closes
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

before(async () => {
  go2rtc = await startFakeGo2rtc();
  const media = {
    status: () => ({ running, reason: '', url: '/media' }),
    target: () => (running ? { apiUrl: `http://127.0.0.1:${go2rtc.address().port}`, authorization: AUTH } : null),
    registerStream: async () => true,
  };
  const store = await createStore(path.join(await mkdtemp(path.join(tmpdir(), 'nvr-proxy-')), 'nvrs.json'));
  app = createApp({ store, service: {}, media, publicDir: CONFIG.publicDir, logger: { info() {}, warn() {}, error() {} } });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  port = app.address().port;
  base = `http://127.0.0.1:${port}`;
});
after(async () => {
  app.closeAllConnections();
  go2rtc.closeAllConnections();
  await new Promise((r) => app.close(r));
  await new Promise((r) => go2rtc.close(r));
});

/** Opens a WebSocket handshake and resolves with { status, headers, socket }. */
function upgrade(pathAndQuery, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      port, host: '127.0.0.1', path: pathAndQuery,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers },
    });
    req.on('upgrade', (res, socket) => resolve({ status: res.statusCode, headers: res.headers, socket }));
    req.on('response', (res) => { res.resume(); resolve({ status: res.statusCode, headers: res.headers }); });
    req.on('error', reject);
    req.end();
  });
}

test('serves the go2rtc player files with go2rtc\'s password added', async () => {
  const res = await fetch(`${base}/media/stream.html?src=${STREAM}&mode=mse`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'file:/stream.html');
  assert.equal((await fetch(`${base}/media/video-rtc.js`)).status, 200);
});

test('the rest of go2rtc\'s API is not reachable through the proxy', async () => {
  const before = seen.length;
  for (const p of ['/media/api/streams', '/media/api/config', '/media/../api/streams', '/media/']) {
    assert.equal((await fetch(base + p)).status, 404, p);
  }
  assert.equal((await fetch(`${base}/media/stream.html`, { method: 'POST', headers: { 'Content-Type': 'application/json' } })).status, 404);
  assert.equal(seen.length, before, 'nothing was forwarded');
});

test('proxies the live WebSocket for this app\'s streams only', async () => {
  const ok = await upgrade(`/media/api/ws?src=${STREAM}&extra=1`, { Origin: base });
  assert.equal(ok.status, 101);
  assert.equal(ok.headers['x-path'], `/api/ws?src=${STREAM}`, 'only src is forwarded');
  assert.equal(ok.headers['x-origin'], '-', 'browser origin is not passed on');
  ok.socket.write('ping');
  const echo = await new Promise((r) => ok.socket.once('data', r));
  assert.equal(String(echo), 'ping');
  const closed = new Promise((r) => ok.socket.once('close', r));
  ok.socket.end();
  await closed; // the browser leaving tears down the go2rtc side too

  assert.equal((await upgrade('/media/api/ws?src=exec:calc', { Origin: base })).status, 404);
  assert.equal((await upgrade('/media/api/ws?src=rtsp://x', { Origin: base })).status, 404);
  assert.equal((await upgrade('/somewhere-else', { Origin: base })).status, 404);
});

test('refuses WebSockets from other websites or rebinding host names', async () => {
  assert.equal((await upgrade(`/media/api/ws?src=${STREAM}`, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await upgrade(`/media/api/ws?src=${STREAM}`, { Host: 'evil.example' })).status, 403);
});

test('says clearly when live video is off', async () => {
  running = false;
  try {
    const res = await fetch(`${base}/media/stream.html`);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, 'MEDIA_DOWN');
    assert.equal((await upgrade(`/media/api/ws?src=${STREAM}`, { Origin: base })).status, 503);
  } finally {
    running = true;
  }
});

test('a stream go2rtc forgot (it restarted) is registered again before the player connects', async () => {
  const { createMediaProxy } = await import('../src/web/media-proxy.js');
  const ensured = [];
  const proxy = createMediaProxy({ target: () => null }, { ensureStream: async (name) => { ensured.push(name); return true; } });
  const socket = { end() {}, destroy() {}, on() {} };
  await proxy.handleUpgrade({ headers: {} }, socket, Buffer.alloc(0), new URL('http://h/media/api/ws?src=nvr_0a1b2c3d_101'));
  assert.deepEqual(ensured, ['nvr_0a1b2c3d_101']);
});
