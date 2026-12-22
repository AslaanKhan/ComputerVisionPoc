// Review fix (2026-12-22): a media or talk upgrade counts as a stream, and talk as started, only once the
// upstream took it (101 Switching Protocols). A refused upgrade (not ISUP, too many talks, the gateway down, an
// unknown play stream) frees its place in limit.concurrentStreams at once and writes no "talk.start". The place
// is reserved when the upgrade is judged, so upgrades judged together cannot overshoot the limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { createMediaAccess } from '../src/web/media-access.js';
import { createSessionOwners } from '../src/web/list-filter.js';
import { createTalkProxy } from '../src/alerts/talk-proxy.js';
import { createMediaProxy } from '../src/web/media-proxy.js';

const SHOP = 'aaaaaaaa';
const req = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
const TALK = new URL(`http://localhost/api/nvrs/${SHOP}/talk/1`);

function contextsOf(limit) {
  return {
    forRequest: async () => Object.freeze({
      principal: Object.freeze({ kind: 'user', userId: 'u1', sessionId: 's1' }),
      snap: { org: { id: 'o1' }, entitlements: new Map([['limit.concurrentStreams', { enabled: true, limit }]]) }, requestId: 'r', ip: '127.0.0.1',
      can: (perm, ref) => (perm === 'talk.use' && ref?.recorderId === SHOP && ref?.cameraNo === 1
        ? { allow: true, obligations: { until: null } } : { allow: false, code: 'PERMISSION_DENIED', status: 403 }),
    }),
  };
}
function fakeSocket() {
  const s = new EventEmitter();
  Object.assign(s, { destroyed: false, writableEnded: false, write() { return true; }, end(c, cb) { cb?.(); },
    destroy() { if (this.destroyed) return; this.destroyed = true; this.emit('close'); } });
  return s;
}

test('the place is reserved when judged; a hold that never links frees it on close and audits nothing', async () => {
  const audits = [];
  const access = createMediaAccess({ contexts: contextsOf(1), owners: createSessionOwners(), audit: { write: async (e) => { audits.push(e); } } });
  const first = await access.judge(req, TALK);
  assert.equal(first.ok, true);
  assert.equal((await access.judge(req, TALK)).status, '429 Too Many Requests', 'reserved at once: no overshoot');
  const socket = fakeSocket();
  first.hold(socket);
  socket.destroy(); // the proxy refused it
  assert.equal((await access.judge(req, TALK)).ok, true, 'the place is free again');
  assert.deepEqual(audits.map((a) => a.action), [], 'no talk.start for a talk that never started');
});

test('once linked: talk.start, and talk.end with the place freed when it closes', async () => {
  const audits = [];
  const access = createMediaAccess({ contexts: contextsOf(1), owners: createSessionOwners(), audit: { write: async (e) => { audits.push(e); } } });
  const verdict = await access.judge(req, TALK);
  const socket = fakeSocket();
  const linked = verdict.hold(socket);
  linked();
  linked(); // twice is once
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(audits.map((a) => a.action), ['talk.start']);
  socket.destroy();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(audits.map((a) => a.action), ['talk.start', 'talk.end']);
  assert.equal((await access.judge(req, TALK)).ok, true);
});

/** The talk proxy in front of a gateway that answers `reply`; resolves with whether onLinked was called. */
async function talkThrough(reply) {
  const gateway = net.createServer((s) => s.once('data', () => s.end(reply)));
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  const proxy = createTalkProxy({ wsUrl: `ws://127.0.0.1:${gateway.address().port}`, token: 'gw', handshakeMs: 2000,
    findRecorder: (id) => ({ id, registrationId: `R${id}` }), canTalk: () => true });
  let linked = 0;
  const server = http.createServer((q, s) => s.end());
  server.on('upgrade', (q, socket, head) => proxy.handleUpgrade(q, socket, head, new URL(q.url, 'http://x'), { org: 'o1', onLinked: () => { linked += 1; } }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    await new Promise((resolve, reject) => {
      const c = net.connect(port, '127.0.0.1', () => c.write([`GET /api/nvrs/${SHOP}/talk/1 HTTP/1.1`, `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13', '', ''].join('\r\n')));
      c.on('data', () => {});
      c.on('close', resolve);
      c.on('error', reject);
    });
    return linked;
  } finally {
    server.close();
    gateway.close();
  }
}

test('talk proxy: onLinked only when the gateway switches protocols', async () => {
  assert.equal(await talkThrough('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'), 1);
  assert.equal(await talkThrough('HTTP/1.1 409 Conflict\r\nContent-Length: 0\r\n\r\n'), 0, 'the gateway refused: never linked');
});

/** The media proxy in front of a go2rtc that answers `reply`; resolves with how often onLinked was called. */
async function mediaThrough(reply) {
  const go2rtc = net.createServer((s) => s.once('data', () => s.end(reply)));
  await new Promise((r) => go2rtc.listen(0, '127.0.0.1', r));
  const proxy = createMediaProxy({ target: () => ({ apiUrl: `http://127.0.0.1:${go2rtc.address().port}`, authorization: 'Basic x' }) });
  let linked = 0;
  const server = http.createServer((q, s) => s.end());
  server.on('upgrade', (q, socket, head) => proxy.handleUpgrade(q, socket, head, new URL(q.url, 'http://x'), { onLinked: () => { linked += 1; } }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    await new Promise((resolve, reject) => {
      const c = net.connect(port, '127.0.0.1', () => c.write([`GET /media/api/ws?src=nvr_${SHOP}_102 HTTP/1.1`, `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13', '', ''].join('\r\n')));
      c.on('data', () => {});
      c.on('close', resolve);
      c.on('error', reject);
    });
    return linked;
  } finally {
    server.close();
    go2rtc.close();
  }
}

test('media proxy: onLinked only when go2rtc switches protocols', async () => {
  assert.equal(await mediaThrough('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'), 1);
  assert.equal(await mediaThrough('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n'), 0, 'go2rtc refused: never linked');
});
