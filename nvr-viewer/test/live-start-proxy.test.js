// The /media proxy times each live start (go2rtc's answer to its first video) and tells the warm
// keeper when players come and go.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createMediaProxy } from '../src/web/media-proxy.js';
import { createLiveStats } from '../src/media/live-stats.js';
import { serverFrame } from '../src/media/ws-frames.js';

const AUTH = 'Basic dTpw';
const quiet = { info() {}, warn() {}, error() {} };
let go2rtc; let app; let port;
const events = [];
const stats = createLiveStats({ logger: quiet });
let warm = false;
const keeper = {
  viewerJoined: (n) => events.push(['joined', n]),
  viewerPlaying: (n) => events.push(['playing', n]),
  viewerLeft: (n) => events.push(['left', n]),
  isWarm: () => warm,
};

before(async () => {
  go2rtc = http.createServer();
  go2rtc.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    socket.on('end', () => socket.end());
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.once('data', async () => { // the player's "mse" request
      socket.write(serverFrame(1, Buffer.from('{"type":"mse","value":"hvc1"}')));
      socket.write(serverFrame(2, Buffer.alloc(600))); // init segment
      await delay(40);
      socket.write(serverFrame(2, Buffer.alloc(70_000))); // first video
    });
  });
  await new Promise((r) => go2rtc.listen(0, '127.0.0.1', r));
  const media = { target: () => ({ apiUrl: `http://127.0.0.1:${go2rtc.address().port}`, authorization: AUTH }) };
  const proxy = createMediaProxy(media, { stats, keeper });
  app = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  app.on('upgrade', (req, socket, head) => proxy.handleUpgrade(req, socket, head, new URL(req.url, 'http://h')));
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  port = app.address().port;
});
after(async () => {
  app.closeAllConnections(); go2rtc.closeAllConnections();
  await new Promise((r) => app.close(r));
  await new Promise((r) => go2rtc.close(r));
});

const play = (src) => new Promise((resolve, reject) => {
  const req = http.request({
    port, host: '127.0.0.1', path: `/media/api/ws?src=${src}`,
    headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' },
  });
  req.on('upgrade', (res, socket) => resolve(socket));
  req.on('error', reject);
  req.end();
});

const until = async (check) => {
  const end = Date.now() + 2000;
  while (!check()) { if (Date.now() > end) throw new Error('timed out'); await delay(5); }
};

test('a live start is timed to its first video segment and the keeper hears of the player', async () => {
  const socket = await play('nvr_0a1b2c3d_102');
  socket.write(Buffer.from([0x81, 0x80, 0, 0, 0, 0])); // an (empty, masked) message so the fake answers
  socket.resume();
  await until(() => stats.summary().some((r) => r.stream === 'nvr_0a1b2c3d_102' && r.starts === 1));
  const row = stats.summary().find((r) => r.stream === 'nvr_0a1b2c3d_102');
  assert.ok(row.serverMs.last >= 40, `first video after the fake's delay (${row.serverMs.last} ms)`);
  assert.ok(row.last.codecsMs <= row.serverMs.last);
  await until(() => events.length === 2);
  assert.deepEqual(events, [['joined', 'nvr_0a1b2c3d_102'], ['playing', 'nvr_0a1b2c3d_102']]);
  socket.destroy();
  await until(() => events.length === 3);
  assert.deepEqual(events[2], ['left', 'nvr_0a1b2c3d_102']);
});

test('a start the keeper held open is marked warm', async () => {
  warm = true;
  try {
    const socket = await play('nvr_0a1b2c3d_202');
    socket.write(Buffer.from([0x81, 0x80, 0, 0, 0, 0]));
    socket.resume();
    await until(() => stats.summary().some((r) => r.stream === 'nvr_0a1b2c3d_202' && r.warmStarts === 1));
    socket.destroy();
  } finally { warm = false; }
});

test('a player that leaves before any video counts as a start without video, and never as playing', async () => {
  const socket = await play('nvr_0a1b2c3d_302');
  socket.destroy();
  await until(() => stats.summary().some((r) => r.stream === 'nvr_0a1b2c3d_302' && r.failed === 1));
  await until(() => events.some((e) => e[0] === 'left' && e[1] === 'nvr_0a1b2c3d_302'));
  assert.equal(events.some((e) => e[0] === 'playing' && e[1] === 'nvr_0a1b2c3d_302'), false);
});
