// Review findings M1 and L1-L5 for CP Plus live video and the Auto Connect listener. Fake
// recorders only, on 127.0.0.1 port 0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { createLiveHub } from '../src/cpplus/live-hub.js';
import { autoConnectLink, createSubLinkRegistry } from '../src/cpplus/sub-links.js';
import { createAutoConnectServer } from '../src/cpplus/autoconnect.js';
import { createCpplusManager } from '../src/cpplus/manager.js';
import { openLiveStream } from '../src/cpplus/media.js';
import { createCpplusVideo } from '../src/cpplus/live-video.js';
import { createLogLimiter, shortId } from '../src/cpplus/log-limit.js';
import { createDialInRecorder, OBSERVED } from './helpers/cpplus-dialin-mock.js';
import { MOCK_PIN } from './helpers/cpplus-mock.js';

const quiet = { info() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Resolves when the socket closes; fails the test after `ms` instead of hanging. */
const closedSoon = (socket, ms = 3000) => new Promise((resolve, reject) => {
  if (socket.destroyed) { resolve(); return; }
  const timer = setTimeout(() => reject(new Error('the connection was not closed')), ms);
  socket.once('close', () => { clearTimeout(timer); resolve(); });
});
const waitFor = async (check, ms = 3000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await sleep(5);
  }
};
const reader = () => ({ frames: [], ended: null, onPacket() {}, onEnd(err) { this.ended = err ?? true; } });

test('M1: evicting a stream that is still starting never lets a third stream run on the recorder', async () => {
  // Arrange: a fake recorder counting the streams it runs; stops take a moment to finish
  let active = 0;
  let most = 0;
  const recorder = (delayMs) => () => {
    active += 1;
    most = Math.max(most, active);
    const up = new EventEmitter();
    up.closed = false;
    let done;
    up.finished = new Promise((r) => { done = r; });
    up.stop = () => {
      if (up.closed) return;
      up.closed = true;
      up.emit('close');
      setTimeout(() => { active -= 1; done(); }, 20);
    };
    return sleep(delayMs).then(() => up);
  };
  const hub = createLiveHub({ maxPerGroup: 2, startGapMs: 0, firstFrameWaitMs: 5, idleMs: 10_000, logger: quiet });
  hub.join('a', recorder(0), reader(), { group: 'nvr' });
  const leaveB = hub.join('b', recorder(150), reader(), { group: 'nvr' });
  await waitFor(() => active === 2);
  leaveB(); // B is unwatched while its start is still on its way
  // Act: a third stream needs B's place
  const c = reader();
  hub.join('c', recorder(0), c, { group: 'nvr' });
  await waitFor(() => hub.status().find((s) => s.key === 'c')?.running);
  // Assert
  assert.equal(most, 2, 'the recorder never ran more than 2');
  assert.equal(c.ended, null, 'the third viewer was not refused');
  hub.stop();
});

const fakeSocket = (address) => Object.assign(new EventEmitter(), { remoteAddress: address });

test('L1: a sub-link wait with no recorder address is refused, and so is a sub-link with no address', async () => {
  const registry = createSubLinkRegistry({ waitMs: 1000 });
  await assert.rejects(registry.expect({ registrationId: 'NVR001', connectId: '9' }), (err) => err.code === 'UNREACHABLE');
  assert.equal(registry.pending, 0);
  const waiting = registry.expect({ registrationId: 'NVR001', connectId: '9', remoteAddress: '192.0.2.5' });
  assert.equal(registry.offer({ registrationId: 'NVR001', connectId: '9', socket: fakeSocket(undefined) }), 'wrong-address');
  assert.equal(registry.offer({ registrationId: 'NVR001', connectId: '9', socket: fakeSocket('') }), 'wrong-address');
  const socket = fakeSocket('::ffff:192.0.2.5');
  assert.equal(registry.offer({ registrationId: 'NVR001', connectId: '9', socket }), 'taken');
  assert.equal(await waiting, socket);
});

test('L3: a stream replaced by a newer one with the same ConnectID does not release the newer one', async () => {
  // Arrange: a recorder that hands out the same ConnectID twice
  const registry = createSubLinkRegistry({ waitMs: 1000 });
  const sent = [];
  const session = {
    remoteAddress: '192.0.2.5',
    f4: async (fields) => {
      sent.push(fields);
      return fields.Method === 'AddObject'
        ? { ...OBSERVED.regSubLinkReply, ConnectID: '9' }
        : { Method: 'DeleteObjectResponse', FaultCode: 'OK' };
    },
  };
  const link = autoConnectLink({ registry, registrationId: 'NVR001', logger: quiet });
  // Act
  const older = link.open(session);
  const newer = link.open(session);
  await assert.rejects(older, /newer/);
  const socket = fakeSocket('192.0.2.5');
  registry.offer({ registrationId: 'NVR001', connectId: '9', socket });
  // Assert
  assert.equal((await newer).socket, socket);
  assert.equal(sent.filter((f) => f.Method === 'DeleteObject').length, 0, 'ConnectID 9 belongs to the newer stream');
});

/** Listener + manager + registry + a dial-in recorder, as in the Auto Connect video tests. */
async function autoConnect(t, { logger = quiet, store } = {}) {
  const REMOTE = {
    id: 'c0ffee02', updatedAt: 't1', vendor: 'cpplus', host: '', registrationId: 'NVR001', username: 'u', password: 'not-a-real-password', tlsPin: MOCK_PIN,
  };
  const sessions = createCpplusManager({ timeoutMs: 3000, logger: quiet });
  const subLinks = createSubLinkRegistry({ waitMs: 2000 });
  const listener = createAutoConnectServer({
    port: 0, host: '127.0.0.1', store: store ?? { list: () => [REMOTE] }, sessions, subLinks, firstFrameWaitMs: 100, timeoutMs: 3000, logger,
  });
  await listener.start();
  const nvr = createDialInRecorder({ port: listener.port() });
  t.after(() => { nvr.close(); sessions.stop(); listener.stop(); });
  return { sessions, subLinks, listener, nvr, REMOTE };
}

test('L2: when the recorder drops the video connection, state 0 and DeleteObject still go on the main session', async (t) => {
  // Arrange
  const env = await autoConnect(t);
  await env.nvr.register();
  await waitFor(() => env.sessions.registeredSession('NVR001'));
  const session = env.sessions.registeredSession('NVR001');
  const link = autoConnectLink({ registry: env.subLinks, registrationId: 'NVR001', logger: quiet });
  const live = await openLiveStream({ session, channel: 0, stream: 0, link, logger: quiet });
  // Act
  env.nvr.subs.get(OBSERVED.connectId).socket.destroy();
  await live.finished;
  // Assert
  const tail = env.nvr.calls.filter((c) => !c.sub && (c.state === '0' || c.Method === 'DeleteObject'));
  assert.deepEqual(tail.map((c) => c.state ?? c.Method), ['0', 'DeleteObject']);
  assert.equal(tail[1].ConnectionID, OBSERVED.connectId);
});

test('L4: two saved records of one Auto Connect device share its stream limit', async (t) => {
  // Arrange: the same Registration ID saved twice, a limit of 1
  const base = { updatedAt: 't1', vendor: 'cpplus', host: '', registrationId: 'NVR001', username: 'u', password: 'p' };
  const records = { aaaaaaa1: { ...base, id: 'aaaaaaa1' }, aaaaaaa3: { ...base, id: 'aaaaaaa3' } };
  const opened = [];
  const openStream = async () => {
    const up = new EventEmitter();
    up.closed = false;
    up.stop = () => { if (!up.closed) { up.closed = true; up.emit('close'); } };
    opened.push(up);
    return up;
  };
  const video = createCpplusVideo({
    store: { get: (id) => records[id] ?? null }, cpplus: { acquire: async () => ({}), registeredSession: () => ({}) },
    subLinks: createSubLinkRegistry(), openStream, maxStreams: 1, startGapMs: 0, logger: quiet,
  });
  assert.equal(await video.start(), true);
  t.after(() => video.stop());
  const urlOf = (id) => new URL(video.liveSource(id, '101').slice('ffmpeg:'.length).split('#')[0]);
  const get = (url) => new Promise((resolve, reject) => { const req = http.get(url, (res) => resolve({ res, req })); req.on('error', reject); });
  // Act
  const first = get(urlOf('aaaaaaa1'));
  await waitFor(() => opened.length === 1);
  opened[0].emit('packet', { frameNo: 1, keyframe: true, video: true, dhav: Buffer.from('x') });
  const a = await first;
  const b = await get(urlOf('aaaaaaa3'));
  // Assert
  assert.equal(a.res.statusCode, 200);
  assert.equal(b.res.statusCode, 503, 'one device, one limit');
  assert.equal(opened.length, 1);
  b.res.resume();
  a.req.destroy();
});

test('L5: listener warnings are rate-limited per address, and device ids are shortened', async (t) => {
  // Arrange: a recorder with an unknown, long id dials in several times
  const warnings = [];
  const logger = { info() {}, warn: (m) => warnings.push(m), error() {} };
  const env = await autoConnect(t, { logger, store: { list: () => [] } });
  const longId = 'X'.repeat(60);
  const stranger = createDialInRecorder({ port: env.listener.port(), registrationId: longId });
  t.after(() => stranger.close());
  // Act
  for (let i = 0; i < 4; i += 1) {
    const { socket } = await stranger.register();
    await closedSoon(socket);
  }
  // Assert
  const unknown = warnings.filter((w) => /unknown device/.test(w));
  assert.equal(unknown.length, 1, warnings.join('\n'));
  assert.ok(!unknown[0].includes(longId), 'the id is shortened');
  assert.ok(unknown[0].includes('X'.repeat(16)));
});

test('L5: the log limiter and shortId', () => {
  let now = 0;
  const limited = createLogLimiter({ everyMs: 1000, now: () => now });
  const lines = [];
  assert.equal(limited('1.2.3.4', () => lines.push('a')), true);
  assert.equal(limited('1.2.3.4', () => lines.push('b')), false);
  assert.equal(limited('5.6.7.8', () => lines.push('c')), true);
  now = 1500;
  assert.equal(limited('1.2.3.4', () => lines.push('d')), true);
  assert.deepEqual(lines, ['a', 'c', 'd']);
  assert.equal(shortId('NVR001'), 'NVR001');
  assert.equal(shortId(`${'a'.repeat(40)}\u0001`).length, 33);
  assert.equal(shortId('a\u0007b'), 'a?b');
});
