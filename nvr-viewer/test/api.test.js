import { test, after, before } from 'node:test';
import http from 'node:http';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { createStore } from '../src/store.js';
import { createNvrService } from '../src/nvr-service.js';
import { CONFIG } from '../src/config.js';
import { closedPort, startMockNvr } from './helpers/mock-nvr.js';

const PASSWORD = 'S3cret!pass';
const silentLogger = { info() {}, warn() {}, error() {} };
let nvr; let server; let base; let registered;

before(async () => {
  nvr = await startMockNvr({ password: PASSWORD });
  registered = [];
  const media = {
    status: () => ({ running: true, reason: '', url: '/media' }),
    target: () => null,
    registerStream: async (name, src) => { registered.push({ name, src }); return true; },
  };
  const store = await createStore(path.join(await mkdtemp(path.join(tmpdir(), 'nvr-api-')), 'nvrs.json'));
  server = createApp({ store, service: createNvrService({ timeoutMs: 2000 }), media, publicDir: CONFIG.publicDir, logger: silentLogger });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await nvr.close();
});

const call = async (method, url, body) => {
  const res = await fetch(base + url, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, type: res.headers.get('content-type'), res };
};
const json = async (method, url, body) => {
  const r = await call(method, url, body);
  return { status: r.status, body: await r.res.json() };
};
const nvrInput = (overrides = {}) => ({ name: 'Site 1', host: '127.0.0.1', httpPort: nvr.port, username: 'admin', password: PASSWORD, ...overrides });

test('test-connection returns device info', async () => {
  const { status, body } = await json('POST', '/api/nvrs/test', nvrInput());
  assert.equal(status, 200);
  assert.equal(body.success, true);
  assert.equal(body.data.model, 'PT-NR3A32-M8');
});

test('test-connection reports wrong password and unreachable NVR with codes', async () => {
  const wrong = await json('POST', '/api/nvrs/test', nvrInput({ password: 'bad' }));
  assert.equal(wrong.body.code, 'AUTH_FAILED');
  const down = await json('POST', '/api/nvrs/test', nvrInput({ httpPort: await closedPort() }));
  assert.equal(down.status, 504);
  assert.equal(down.body.code, 'UNREACHABLE');
});

test('invalid input and bad JSON are rejected with 400', async () => {
  const invalid = await json('POST', '/api/nvrs', { host: 'http://x/y' });
  assert.equal(invalid.status, 400);
  assert.ok(invalid.body.details.length >= 3);
  const res = await fetch(`${base}/api/nvrs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{oops' });
  assert.equal(res.status, 400);
});

test('full flow: add, list without password, cameras, snapshot, delete', async () => {
  const added = await json('POST', '/api/nvrs', nvrInput());
  assert.equal(added.status, 201);
  const { id } = added.body.data;
  assert.equal(added.body.data.password, undefined);

  const list = await json('GET', '/api/nvrs');
  assert.equal(list.body.data.length, 1);
  assert.ok(!JSON.stringify(list.body).includes(PASSWORD));

  const cams = await json('GET', `/api/nvrs/${id}/cameras`);
  assert.equal(cams.status, 200);
  assert.deepEqual(cams.body.data.cameras.map((c) => c.name), ['Gate', 'Parking', 'Camera 03']);
  assert.equal(cams.body.data.cameras[0].main.stream, `nvr_${id}_101`);
  assert.equal(cams.body.data.cameras[0].main.live, true, 'registered with the media server, so it can play live');
  assert.ok(!JSON.stringify(cams.body).includes(PASSWORD), 'camera list never exposes the password');
  const gate = registered.find((r) => r.name === `nvr_${id}_101`);
  // The camera's own stream first; an H.264 copy only for browsers that cannot play it.
  assert.deepEqual(gate.src, [
    `rtsp://admin:${encodeURIComponent(PASSWORD)}@127.0.0.1:554/Streaming/Channels/101`,
    `ffmpeg:nvr_${id}_101#video=h264`,
  ]);

  const overview = await json('GET', `/api/nvrs/${id}/overview`);
  assert.equal(overview.status, 200);
  assert.equal(overview.body.data.device.model, 'PT-NR3A32-M8');
  assert.equal(overview.body.data.disks.length, 2);
  assert.equal(overview.body.data.time.mode, 'NTP');
  assert.equal(typeof overview.body.data.checkedAt, 'number');
  assert.equal(cams.body.data.cameras[0].protocol, 'HIKVISION');
  assert.equal(cams.body.data.cameras[0].main.bitrateKbps, 4096);

  const snap = await call('GET', `/api/nvrs/${id}/snapshot/101`);
  assert.equal(snap.status, 200);
  assert.equal(snap.type, 'image/jpeg');
  assert.equal(Buffer.from(await snap.res.arrayBuffer())[0], 0xff);

  const missingSnap = await json('GET', `/api/nvrs/${id}/snapshot/201`);
  assert.equal(missingSnap.body.code, 'NOT_FOUND');

  assert.equal((await json('DELETE', `/api/nvrs/${id}`)).status, 200);
  assert.equal((await json('DELETE', `/api/nvrs/${id}`)).status, 404);
  assert.equal((await json('GET', `/api/nvrs/${id}/cameras`)).status, 404);
});

test('status endpoint reports the media server', async () => {
  const { body } = await json('GET', '/api/status');
  assert.equal(body.data.media.running, true);
  assert.deepEqual(body.data.autoConnect, { enabled: false, port: null }, 'off unless a port is configured');
  assert.deepEqual(body.data.phoneLinks, [], 'no phone addresses unless the server was given some');
});

test('serves the UI and blocks path traversal', async () => {
  const index = await call('GET', '/');
  assert.equal(index.status, 200);
  assert.match(index.type, /text\/html/);
  assert.equal((await call('GET', '/%2e%2e/package.json')).status, 404);
  assert.equal((await call('GET', '/api/unknown')).status, 404);
});

test('blocks cross-site writes, non-JSON bodies and rebinding host names', async () => {
  const post = (headers) => fetch(`${base}/api/nvrs`, { method: 'POST', headers, body: JSON.stringify(nvrInput()) });
  const cross = await post({ 'Content-Type': 'application/json', Origin: 'https://evil.example' });
  assert.equal(cross.status, 403);
  assert.equal((await cross.json()).code, 'CROSS_ORIGIN');
  assert.equal((await post({ 'Content-Type': 'text/plain' })).status, 415);
  const sameSite = await post({ 'Content-Type': 'application/json', Origin: base });
  assert.equal(sameSite.status, 201);
  await json('DELETE', `/api/nvrs/${(await sameSite.json()).data.id}`);

  const rebound = await new Promise((resolve) => {
    http.get({ port: new URL(base).port, host: '127.0.0.1', path: '/api/nvrs', headers: { Host: 'evil.example' } }, resolve);
  });
  rebound.resume();
  assert.equal(rebound.statusCode, 403);
});

test('health reports online, a rejected login and a dead NVR without failing the request', async () => {
  const add = async (overrides) => (await json('POST', '/api/nvrs', nvrInput(overrides))).body.data.id;
  const ids = [await add({}), await add({ password: 'bad' }), await add({ httpPort: await closedPort() })];
  const [online, auth, offline] = await Promise.all(ids.map((id) => json('GET', `/api/nvrs/${id}/health`)));

  assert.equal(online.status, 200);
  assert.equal(online.body.data.status, 'online');
  assert.equal(typeof online.body.data.latencyMs, 'number');
  assert.equal(typeof online.body.data.checkedAt, 'number');

  assert.equal(auth.status, 200);
  assert.equal(auth.body.data.status, 'auth');
  assert.equal(auth.body.data.code, 'AUTH_FAILED');

  assert.equal(offline.status, 200);
  assert.equal(offline.body.data.status, 'offline');
  assert.equal(offline.body.data.code, 'UNREACHABLE');
  assert.ok(!JSON.stringify([online, auth, offline]).includes(PASSWORD), 'health never exposes the password');

  assert.equal((await json('GET', '/api/nvrs/ffffffff/health')).status, 404);
  await Promise.all(ids.map((id) => json('DELETE', `/api/nvrs/${id}`)));
});
