// live.lowLatency (spec §9.4 step 6): when it does not hold on the camera, the media proxy reads what the
// player sends and closes the socket with 4403 on a WebRTC message ({"type":"webrtc/offer"…}); MSE frames
// pass through byte for byte. Someone who holds it, and the legacy principal, are not inspected at all.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createOfferGuard, clientTextFrame } from '../src/media/ws-frames.js';
import { createMediaAccess, closeFrame, refusesWebrtc } from '../src/web/media-access.js';
import { createMediaProxy } from '../src/web/media-proxy.js';
import { createSessionOwners } from '../src/web/list-filter.js';

const SHOP = 'aaaaaaaa';
const DENIED = Object.freeze({ allow: false, code: 'PERMISSION_DENIED', status: 403 });

/** Runs bytes through a guard, `size` bytes at a time: { out: what it passed on, refused }. */
async function through(bytes, size = bytes.length) {
  let refused = 0;
  const guard = createOfferGuard({ onOffer: () => { refused += 1; } });
  const out = [];
  guard.on('data', (b) => out.push(b));
  for (let i = 0; i < bytes.length; i += size) guard.write(bytes.subarray(i, i + size));
  await delay(0);
  return { out: Buffer.concat(out), refused };
}

/** A masked client frame with any opcode and FIN bit. */
function clientFrame(opcode, payload, fin = true) {
  const mask = Buffer.from([1, 2, 3, 4]);
  const first = (fin ? 0x80 : 0) | opcode;
  const head = payload.length < 126 ? Buffer.from([first, 0x80 | payload.length])
    : Buffer.from([first, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([head, mask,
    Buffer.from(payload.map((b, i) => b ^ mask[i % 4]))]);
}

const MSE = clientTextFrame('{"type":"mse","value":"avc1.640029,hvc1.1.6.L153.B0,mp4a.40.2"}');
const OFFER = clientTextFrame(`{"type":"webrtc/offer","value":"v=0\\r\\no=- 1 1 IN IP4 0.0.0.0\\r\\n${'a=x\\r\\n'.repeat(200)}"}`);

test('MSE requests, pings and binary frames pass through byte for byte, however the bytes are split', async () => {
  const bytes = Buffer.concat([MSE, clientFrame(9, Buffer.from('ping')), clientFrame(2, Buffer.alloc(300, 7)), MSE]);
  for (const size of [bytes.length, 1, 7]) {
    const { out, refused } = await through(bytes, size);
    assert.equal(refused, 0);
    assert.deepEqual(out, bytes, `in chunks of ${size}`);
  }
});

test('a WebRTC offer is refused and not passed on; what came before it is', async () => {
  const { out, refused } = await through(Buffer.concat([MSE, OFFER, MSE]), 5);
  assert.equal(refused, 1);
  assert.deepEqual(out, MSE, 'only the first MSE request went through');
});

test('an offer split over fragments, or the key placed after the value, is still refused', async () => {
  const text = Buffer.from('{"type":"webrtc/offer","value":"v=0"}');
  const fragmented = Buffer.concat([clientFrame(1, text.subarray(0, 10), false), clientFrame(0, text.subarray(10))]);
  assert.equal((await through(fragmented, 3)).refused, 1);
  assert.equal((await through(clientTextFrame('{"value":"v=0","type":"webrtc/offer"}'))).refused, 1);
  assert.equal((await through(clientTextFrame('{"type":"webrtc/candidate","value":"x"}'))).refused, 1, 'any webrtc/* message');
});

test('a message too long to be a player request is refused (it cannot be read cheaply)', async () => {
  const big = Buffer.alloc(70_000, 0x20);
  const frame = Buffer.concat([Buffer.from([0x81, 0x80 | 127]), Buffer.from([0, 0, 0, 0, 0, 1, 0x11, 0x70]), Buffer.alloc(4), big]);
  assert.equal((await through(frame, 4096)).refused, 1);
});

/** Contexts of a user who holds `perms` on the shop's camera 1. */
const contextsOf = (perms, kind = 'user') => ({
  forRequest: async () => Object.freeze({
    principal: Object.freeze({ kind, userId: 'u1', sessionId: 's1' }), snap: { org: { id: 'o1' }, entitlements: new Map([['limit.concurrentStreams', { enabled: true, limit: null }]]) },
    requestId: 'r', ip: '127.0.0.1',
    can: (perm, ref) => (perms.includes(perm) && ref?.recorderId === SHOP && ref?.cameraNo === 1 ? { allow: true, obligations: {} } : DENIED),
  }),
});
const LIVE = new URL(`http://localhost/media/api/ws?src=nvr_${SHOP}_102`);
const leased = [];
afterEach(() => leased.splice(0).forEach((s) => s.emit('close')));
async function leasedSocket(contexts) {
  const socket = Object.assign(new EventEmitter(), { write() { return true; }, end() {}, destroy() {} });
  leased.push(socket);
  const verdict = await createMediaAccess({ contexts, owners: createSessionOwners() }).judge({ headers: {} }, LIVE);
  assert.equal(verdict.ok, true);
  verdict.lease(socket);
  return socket;
}

test('the lease marks a socket for inspection only when live.lowLatency does not hold on the camera', async () => {
  assert.equal(refusesWebrtc(await leasedSocket(contextsOf(['live.view']))), true);
  assert.equal(refusesWebrtc(await leasedSocket(contextsOf(['live.view', 'live.lowLatency']))), false);
  assert.equal(refusesWebrtc(await leasedSocket(contextsOf([], 'legacy'))), false, 'the legacy principal is not inspected');
});

// Through the real proxy: a fake go2rtc records what reaches it.
let go2rtc; let app; let port;
const received = [];
let allowLowLatency = false;
/** Upgraded sockets are not the servers' any more (closeAllConnections misses them): closed in after(). */
const sockets = new Set();
const track = (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); };
before(async () => {
  go2rtc = http.createServer();
  go2rtc.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    track(socket);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', (b) => received.push(b));
  });
  await new Promise((r) => go2rtc.listen(0, '127.0.0.1', r));
  const media = { target: () => ({ apiUrl: `http://127.0.0.1:${go2rtc.address().port}`, authorization: 'Basic dTpw' }) };
  const proxy = createMediaProxy(media);
  app = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  app.on('upgrade', async (req, socket, head) => {
    track(socket);
    // As app.js does: judged and leased first, then handed to the proxy.
    const url = new URL(req.url, 'http://h');
    const perms = allowLowLatency ? ['live.view', 'live.lowLatency'] : ['live.view'];
    const verdict = await createMediaAccess({ contexts: contextsOf(perms), owners: createSessionOwners() }).judge(req, url);
    if (!verdict.ok) { proxy.refuseUpgrade(socket, verdict.status); return; }
    verdict.lease(socket);
    proxy.handleUpgrade(req, socket, head, url);
  });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  port = app.address().port;
});
after(async () => {
  for (const socket of sockets) socket.destroy();
  app.closeAllConnections(); go2rtc.closeAllConnections();
  await new Promise((r) => app.close(r));
  await new Promise((r) => go2rtc.close(r));
});

const play = () => new Promise((resolve, reject) => {
  const req = http.request({
    port, host: '127.0.0.1', path: `/media/api/ws?src=nvr_${SHOP}_102`,
    headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' },
  });
  req.on('upgrade', (res, socket) => { track(socket); resolve(socket); });
  // A refused upgrade is an ordinary answer: fail rather than wait for an upgrade that never comes.
  req.on('response', (res) => { res.resume(); reject(new Error(`the upgrade was answered ${res.statusCode}`)); });
  req.on('error', reject);
  req.setTimeout(5000, () => req.destroy(new Error('no answer to the upgrade')));
  req.end();
});
/** The proxy tests fail rather than hang when something stalls under load. */
const PROXY_TEST = Object.freeze({ timeout: 15_000 });
const until = async (check) => {
  const end = Date.now() + 2000;
  while (!check()) { if (Date.now() > end) throw new Error('timed out'); await delay(5); }
};

test('through the proxy: without live.lowLatency an offer closes the socket with 4403 and never reaches go2rtc', PROXY_TEST, async () => {
  received.length = 0;
  allowLowLatency = false;
  const socket = await play();
  const back = [];
  socket.on('data', (b) => back.push(b));
  let closed = false;
  socket.on('close', () => { closed = true; });
  socket.write(MSE);
  await until(() => Buffer.concat(received).includes(MSE));
  socket.write(OFFER);
  await until(() => closed);
  assert.ok(Buffer.concat(back).includes(closeFrame(4403, 'low-latency video is off')), 'the player is told why');
  assert.equal(Buffer.concat(received).includes(OFFER.subarray(6, 40)), false, 'the offer did not reach go2rtc');
});

test('through the proxy: with live.lowLatency the offer goes through untouched', PROXY_TEST, async () => {
  received.length = 0;
  allowLowLatency = true;
  const socket = await play();
  socket.write(OFFER);
  await until(() => Buffer.concat(received).includes(OFFER));
  socket.destroy();
});
