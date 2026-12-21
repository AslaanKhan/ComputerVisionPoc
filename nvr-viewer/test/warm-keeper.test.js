import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createWarmKeeper, KEEPER_CODECS } from '../src/media/warm-keeper.js';

const AUTH = `Basic ${Buffer.from('u:p').toString('base64')}`;
const quiet = { info() {}, warn() {}, error() {} };
let go2rtc;
/** Every keeper connection the fake go2rtc got: { url, auth, messages: string[], open } */
const conns = [];

/** Unmasks one client text frame (short payloads only, as the keeper sends). */
const readClientText = (buf) => {
  const len = buf[1] & 0x7f;
  const mask = buf.subarray(2, 6);
  return Buffer.from(buf.subarray(6, 6 + len).map((b, i) => b ^ mask[i % 4])).toString();
};

before(async () => {
  go2rtc = http.createServer();
  go2rtc.on('upgrade', (req, socket) => {
    const conn = { url: req.url, auth: req.headers.authorization, messages: [], open: true };
    conns.push(conn);
    socket.on('close', () => { conn.open = false; });
    socket.on('error', () => {});
    socket.on('end', () => socket.end()); // like go2rtc: close when the player closes
    if (req.headers.authorization !== AUTH) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', (d) => {
      conn.messages.push(readClientText(d));
      socket.write(Buffer.from([0x82, 3, 1, 2, 3])); // video the keeper must swallow
    });
  });
  await new Promise((r) => go2rtc.listen(0, '127.0.0.1', r));
});
after(async () => {
  go2rtc.closeAllConnections();
  await new Promise((r) => go2rtc.close(r));
});

const target = () => ({ apiUrl: `http://127.0.0.1:${go2rtc.address().port}`, authorization: AUTH });
const keeperWith = (opts = {}) => createWarmKeeper({ target, holdMs: 150, handoffMs: 30, canKeep: () => true, logger: quiet, ...opts });
const until = async (check, ms = 2000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await delay(5);
  }
};

test('a sub stream nobody watches any more is held open for a while, then let go', async () => {
  conns.length = 0;
  const keeper = keeperWith();
  keeper.viewerJoined('nvr_0a1b2c3d_102');
  assert.equal(conns.length, 0, 'nothing is held while someone watches');
  keeper.viewerLeft('nvr_0a1b2c3d_102');
  await until(() => conns[0]?.messages.length === 1);
  assert.equal(conns[0].url, '/api/ws?src=nvr_0a1b2c3d_102');
  assert.equal(conns[0].auth, AUTH);
  assert.deepEqual(JSON.parse(conns[0].messages[0]), { type: 'mse', value: KEEPER_CODECS });
  assert.equal(keeper.isWarm('nvr_0a1b2c3d_102'), true);
  await until(() => !conns[0].open);
  assert.equal(keeper.isWarm('nvr_0a1b2c3d_102'), false);
  keeper.stop();
});

test('a viewer coming back takes over: the hold ends shortly after, not at once', async () => {
  conns.length = 0;
  const keeper = keeperWith({ holdMs: 10_000 });
  keeper.viewerJoined('nvr_0a1b2c3d_202');
  keeper.viewerLeft('nvr_0a1b2c3d_202');
  await until(() => conns[0]?.messages.length === 1);
  keeper.viewerJoined('nvr_0a1b2c3d_202');
  assert.equal(conns[0].open, true, 'still open while the new viewer attaches');
  await until(() => !conns[0].open);
  keeper.stop();
});

test('a viewer that leaves during the handoff gets the full hold again, on the same connection', async () => {
  conns.length = 0;
  const keeper = keeperWith({ holdMs: 300, handoffMs: 100 });
  keeper.viewerJoined('nvr_0a1b2c3d_502');
  keeper.viewerLeft('nvr_0a1b2c3d_502');
  await until(() => conns[0]?.messages.length === 1);
  keeper.viewerJoined('nvr_0a1b2c3d_502');
  keeper.viewerLeft('nvr_0a1b2c3d_502'); // a short look, gone before the handoff ends
  await delay(180);
  assert.equal(conns[0].open, true, 'not let go at the end of the handoff');
  assert.equal(conns.length, 1, 'no second connection');
  await until(() => !conns[0].open);
  keeper.stop();
});

test('main streams, recorders that cannot be held, and a hold time of 0 hold nothing', async () => {
  conns.length = 0;
  const a = keeperWith();
  a.viewerJoined('nvr_0a1b2c3d_101');
  a.viewerLeft('nvr_0a1b2c3d_101');
  const b = keeperWith({ canKeep: () => false });
  b.viewerJoined('nvr_0a1b2c3d_102');
  b.viewerLeft('nvr_0a1b2c3d_102');
  const c = keeperWith({ holdMs: 0 });
  c.viewerJoined('nvr_0a1b2c3d_102');
  c.viewerLeft('nvr_0a1b2c3d_102');
  const d = keeperWith({ target: () => null }); // live video is off
  d.viewerJoined('nvr_0a1b2c3d_102');
  d.viewerLeft('nvr_0a1b2c3d_102');
  await delay(60);
  assert.equal(conns.length, 0);
  [a, b, c, d].forEach((k) => k.stop());
});

test('a second viewer keeps the stream in use: leaving once holds nothing', async () => {
  conns.length = 0;
  const keeper = keeperWith();
  keeper.viewerJoined('nvr_0a1b2c3d_302');
  keeper.viewerJoined('nvr_0a1b2c3d_302');
  keeper.viewerLeft('nvr_0a1b2c3d_302');
  await delay(60);
  assert.equal(conns.length, 0);
  keeper.stop();
});

test('watching a main stream lets go of that recorder\'s held sub streams (its upload is for the big picture)', async () => {
  conns.length = 0;
  const keeper = keeperWith({ holdMs: 10_000 });
  for (const name of ['nvr_0a1b2c3d_102', 'nvr_0a1b2c3d_202', 'nvr_99999999_102']) {
    keeper.viewerJoined(name);
    keeper.viewerLeft(name);
  }
  await until(() => conns.filter((c) => c.messages.length).length === 3);
  keeper.viewerJoined('nvr_0a1b2c3d_401');
  await until(() => conns.filter((c) => !c.open).length === 2);
  assert.equal(conns.find((c) => c.url.includes('99999999')).open, true, 'another recorder keeps its hold');
  assert.deepEqual(keeper.status().map((s) => s.stream), ['nvr_99999999_102']);
  keeper.stop();
  await until(() => conns.every((c) => !c.open));
});

test('a refused hold (wrong go2rtc password) is dropped quietly', async () => {
  conns.length = 0;
  const keeper = keeperWith({ target: () => ({ ...target(), authorization: 'Basic eDp5' }) });
  keeper.viewerJoined('nvr_0a1b2c3d_102');
  keeper.viewerLeft('nvr_0a1b2c3d_102');
  await until(() => conns.length === 1 && !conns[0].open);
  await until(() => !keeper.isWarm('nvr_0a1b2c3d_102'));
  keeper.stop();
});
