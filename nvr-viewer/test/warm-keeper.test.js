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

/** A viewer that joins and plays (its first video came). */
const watch = (keeper, name) => { keeper.viewerJoined(name); keeper.viewerPlaying(name); };

test('a playing sub stream gets our own player alongside, kept a while after the last viewer leaves', async () => {
  conns.length = 0;
  const keeper = keeperWith();
  keeper.viewerJoined('nvr_0a1b2c3d_102');
  assert.equal(conns.length, 0, 'nothing before the stream has played');
  keeper.viewerPlaying('nvr_0a1b2c3d_102');
  await until(() => conns[0]?.messages.length === 1);
  assert.equal(conns[0].url, '/api/ws?src=nvr_0a1b2c3d_102');
  assert.equal(conns[0].auth, AUTH);
  assert.deepEqual(JSON.parse(conns[0].messages[0]), { type: 'mse', value: KEEPER_CODECS });
  assert.equal(keeper.isWarm('nvr_0a1b2c3d_102'), false, 'watched, so not "kept warm"');
  await delay(200);
  assert.equal(conns[0].open, true, 'no time limit while someone watches');
  keeper.viewerLeft('nvr_0a1b2c3d_102');
  assert.equal(keeper.isWarm('nvr_0a1b2c3d_102'), true, 'already attached when the viewer leaves: no gap');
  await until(() => !conns[0].open);
  assert.equal(keeper.isWarm('nvr_0a1b2c3d_102'), false);
  keeper.stop();
});

test('a viewer coming back keeps the same hold; it ends only after the last one leaves again', async () => {
  conns.length = 0;
  const keeper = keeperWith({ holdMs: 150 });
  watch(keeper, 'nvr_0a1b2c3d_202');
  await until(() => conns[0]?.messages.length === 1);
  keeper.viewerLeft('nvr_0a1b2c3d_202');
  await delay(80);
  watch(keeper, 'nvr_0a1b2c3d_202');
  await delay(150);
  assert.equal(conns[0].open, true, 'the timer stopped when the viewer came back');
  assert.equal(conns.length, 1, 'no second connection');
  keeper.viewerLeft('nvr_0a1b2c3d_202');
  await until(() => !conns[0].open);
  keeper.stop();
});

test('a start that never played (refused, no video) holds nothing: the recorder is not dialled again', async () => {
  conns.length = 0;
  const keeper = keeperWith();
  keeper.viewerJoined('nvr_0a1b2c3d_102');
  keeper.viewerLeft('nvr_0a1b2c3d_102');
  await delay(60);
  assert.equal(conns.length, 0);
  keeper.stop();
});

test('main streams, recorders that cannot be held, and a hold time of 0 hold nothing', async () => {
  conns.length = 0;
  const keepers = [keeperWith(), keeperWith({ canKeep: () => false }), keeperWith({ holdMs: 0 }), keeperWith({ target: () => null })];
  watch(keepers[0], 'nvr_0a1b2c3d_101');
  keepers.slice(1).forEach((k) => watch(k, 'nvr_0a1b2c3d_102'));
  await delay(60);
  assert.equal(conns.length, 0);
  keepers.forEach((k) => k.stop());
});

test('a second viewer keeps the stream in use: leaving once starts no timer', async () => {
  conns.length = 0;
  const keeper = keeperWith({ holdMs: 50 });
  watch(keeper, 'nvr_0a1b2c3d_302');
  watch(keeper, 'nvr_0a1b2c3d_302');
  keeper.viewerLeft('nvr_0a1b2c3d_302');
  await until(() => conns[0]?.messages.length === 1);
  await delay(120);
  assert.equal(conns[0].open, true);
  assert.equal(conns.length, 1, 'one hold per stream');
  keeper.stop();
});

test('while a recorder\'s main stream is watched, its sub streams are not held unwatched', async () => {
  conns.length = 0;
  const keeper = keeperWith({ holdMs: 10_000 });
  for (const name of ['nvr_0a1b2c3d_102', 'nvr_0a1b2c3d_202', 'nvr_99999999_102']) watch(keeper, name);
  await until(() => conns.filter((c) => c.messages.length).length === 3);
  keeper.viewerLeft('nvr_0a1b2c3d_102'); // held unwatched until the main stream starts
  watch(keeper, 'nvr_0a1b2c3d_401'); // enlarge: the main stream is watched
  keeper.viewerLeft('nvr_0a1b2c3d_202'); // leaves after the main stream joined (focus layouts, races)
  keeper.viewerLeft('nvr_99999999_102');
  await until(() => conns.filter((c) => c.url.includes('0a1b2c3d') && !c.open).length === 2);
  assert.equal(conns.find((c) => c.url.includes('99999999')).open, true, 'another recorder keeps its hold');
  assert.deepEqual(keeper.status().map((s) => s.stream), ['nvr_99999999_102']);
  keeper.stop();
  await until(() => conns.every((c) => !c.open));
});

test('a sub stream watched next to its recorder\'s main stream (focus layout) is held while watched', async () => {
  conns.length = 0;
  const keeper = keeperWith({ holdMs: 10_000 });
  watch(keeper, 'nvr_0a1b2c3d_101');
  watch(keeper, 'nvr_0a1b2c3d_202');
  await until(() => conns[0]?.messages.length === 1);
  keeper.viewerLeft('nvr_0a1b2c3d_202');
  await until(() => !conns[0].open);
  keeper.stop();
});

test('at most a set number of unwatched streams per recorder are held; the oldest goes first', async () => {
  conns.length = 0;
  const keeper = keeperWith({ holdMs: 10_000, maxUnwatched: 2 });
  for (const n of [1, 2, 3]) watch(keeper, `nvr_0a1b2c3d_${n}02`);
  await until(() => conns.filter((c) => c.messages.length).length === 3);
  for (const n of [1, 2, 3]) { keeper.viewerLeft(`nvr_0a1b2c3d_${n}02`); await delay(5); }
  await until(() => conns.filter((c) => !c.open).length === 1);
  assert.equal(conns.find((c) => !c.open).url, '/api/ws?src=nvr_0a1b2c3d_102');
  keeper.stop();
});

test('a refused hold (wrong go2rtc password) is dropped quietly', async () => {
  conns.length = 0;
  const keeper = keeperWith({ target: () => ({ ...target(), authorization: 'Basic eDp5' }) });
  watch(keeper, 'nvr_0a1b2c3d_102');
  await until(() => conns.length === 1 && !conns[0].open);
  keeper.viewerLeft('nvr_0a1b2c3d_102');
  await until(() => !keeper.isWarm('nvr_0a1b2c3d_102'));
  keeper.stop();
});

test('canKeep may answer with a promise: a yes holds the stream, a no or a failed lookup does not', async () => {
  conns.length = 0;
  const yes = keeperWith({ canKeep: async () => true });
  const no = keeperWith({ canKeep: async () => false });
  const broken = keeperWith({ canKeep: async () => { throw new Error('database away'); } });
  watch(no, 'nvr_0a1b2c3d_202');
  watch(broken, 'nvr_0a1b2c3d_302');
  await delay(60);
  assert.equal(conns.length, 0);
  watch(yes, 'nvr_0a1b2c3d_102');
  await until(() => conns.length === 1);
  [yes, no, broken].forEach((k) => k.stop());
});
