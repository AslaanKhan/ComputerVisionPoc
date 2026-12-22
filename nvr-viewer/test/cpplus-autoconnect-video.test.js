// Auto Connect live video (P2), end to end against a fake recorder that dials in to the
// listener on a random loopback port: registration, RegSubLink, the recorder's dial-back,
// AckSubChannel, Monitor.General, video, and the stop (state 0, then DeleteObject).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createAutoConnectServer } from '../src/cpplus/autoconnect.js';
import { createCpplusManager } from '../src/cpplus/manager.js';
import { openLiveStream } from '../src/cpplus/media.js';
import { autoConnectLink, createSubLinkRegistry } from '../src/cpplus/sub-links.js';
import { createCpplusVideo } from '../src/cpplus/live-video.js';
import { bcPieces, cpavPacket, MOCK_PIN, SESSION_ID } from './helpers/cpplus-mock.js';
import { createDialInRecorder, OBSERVED } from './helpers/cpplus-dialin-mock.js';

const REMOTE = Object.freeze({
  id: 'c0ffee02', updatedAt: 't1', vendor: 'cpplus', host: '', registrationId: 'NVR001', username: 'u', password: 'not-a-real-password',
  tlsPin: MOCK_PIN, // approved by the admin: only then does the listener sign in
});
const quiet = { info() {}, warn() {}, error() {} };
const REG_SUB_LINK = 'Dahua.Device.Network.RegSubLink.Port';

const waitFor = async (check, ms = 3000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** Listener (port 0, loopback) + manager + registry, with optional live video off. */
async function setup(t, { video = true, waitMs = 2000, firstFrameWaitMs = 300, recorder = {} } = {}) {
  const sessions = createCpplusManager({ timeoutMs: 3000, logger: quiet });
  const subLinks = video ? createSubLinkRegistry({ waitMs }) : null;
  const listener = createAutoConnectServer({
    port: 0, host: '127.0.0.1', store: { list: () => [REMOTE] }, sessions, subLinks, firstFrameWaitMs, timeoutMs: 3000, logger: quiet,
  });
  await listener.start();
  const nvr = createDialInRecorder({ port: listener.port(), ...recorder });
  t.after(() => { nvr.close(); sessions.stop(); listener.stop(); });
  return { sessions, subLinks, listener, nvr };
}

const registered = async ({ sessions, nvr }, opts) => {
  const dial = await nvr.register(opts);
  await waitFor(() => sessions.registeredSession('NVR001'));
  return { dial, session: sessions.registeredSession('NVR001') };
};

const video = (frames) => bcPieces(Buffer.concat(frames.map((frameNo) => cpavPacket({ frameNo }))));

test('a stream over Auto Connect: RegSubLink, dial-back, AckSubChannel, video, then state 0 and DeleteObject', async (t) => {
  // Arrange: the recorder speaks first, as it does when the listener waits.
  const env = await setup(t);
  const { dial, session } = await registered(env);
  assert.equal(dial.sawPreambleFirst, false, 'the listener waited for the registration');
  const link = autoConnectLink({ registry: env.subLinks, registrationId: 'NVR001', logger: quiet });
  // Act
  const live = await openLiveStream({ session, channel: 1, stream: 1, link, logger: quiet });
  const got = [];
  live.on('packet', (p) => got.push(p.frameNo));
  env.nvr.push(OBSERVED.connectId, video([1, 2, 3]));
  await waitFor(() => got.length === 3);
  live.stop();
  await live.finished;
  await waitFor(() => env.nvr.subs.get(OBSERVED.connectId).closed);
  // Assert: only the observed sequence, in order
  const control = env.nvr.calls.filter((c) => c.Method && !c.sub).map((c) => `${c.Method} ${c.ParameterName.split('.').pop()} ${c.state ?? ''}`.trim());
  assert.deepEqual(control, ['AddObject Port', 'GetParameterNames General 1', 'GetParameterNames General 0', 'DeleteObject Passive']);
  const add = env.nvr.calls.find((c) => c.ParameterName === REG_SUB_LINK);
  assert.deepEqual({ ...add, TransactionID: 'x' }, { TransactionID: 'x', Method: 'AddObject', ParameterName: REG_SUB_LINK, Use: '3', IP: '0.0.0.0', Port: '0', Token: '' });
  const ack = env.nvr.calls.find((c) => c.sub && c.Method);
  assert.deepEqual([ack.ParameterName, ack.SessionID, ack.ConnectionID, ack.Encrypt],
    ['Dahua.Device.Network.ControlConnection.AckSubChannel', String(SESSION_ID), OBSERVED.connectId, '0']);
  const start = env.nvr.calls.find((c) => c.state === '1');
  assert.deepEqual([start.channel, start.stream, start.ConnectionID], ['1', '1', OBSERVED.connectId]);
  assert.equal(env.nvr.calls.find((c) => c.Method === 'DeleteObject').ConnectionID, OBSERVED.connectId);
  assert.equal(env.nvr.subs.get(OBSERVED.connectId).gotPreamble, false, 'never a preamble on the sub-link');
  assert.deepEqual(got, [1, 2, 3]);
  assert.equal(env.subLinks.pending, 0);
});

test('a recorder that waits for the preamble still registers (registration after the reply)', async (t) => {
  const env = await setup(t, { firstFrameWaitMs: 60, recorder: { speakFirst: false } });
  const { session } = await registered(env);
  assert.equal(session.registrationId, 'NVR001');
});

test('a first dial that drops right after the preamble is tolerated; the next one registers', async (t) => {
  const env = await setup(t);
  await env.nvr.register({ dropAfterPreamble: true });
  const { session } = await registered(env);
  assert.equal(session.sessionId, SESSION_ID);
});

test('with live video off the listener speaks at once, as before', async (t) => {
  const env = await setup(t, { video: false });
  const { dial } = await registered(env);
  assert.equal(dial.sawPreambleFirst, true);
});

test('a sub-link nobody waits for, and a dial with an unknown first frame, are closed without a preamble', async (t) => {
  const env = await setup(t);
  await registered(env);
  const stray = await env.nvr.dialRaw(OBSERVED.subLinkRegistration);
  const odd = await env.nvr.dialRaw(Buffer.alloc(32, 0x11));
  const got = [];
  stray.on('data', (d) => got.push(d));
  await Promise.all([new Promise((r) => stray.once('close', r)), new Promise((r) => odd.once('close', r))]);
  assert.equal(got.length, 0);
  assert.ok(env.sessions.registeredSession('NVR001'), 'the main session is untouched');
});

test('no dial-back: the stream fails with a timeout and the ConnectID is released', async (t) => {
  const env = await setup(t, { waitMs: 150, recorder: { dialBack: false } });
  const { session } = await registered(env);
  const link = autoConnectLink({ registry: env.subLinks, registrationId: 'NVR001', logger: quiet });
  await assert.rejects(openLiveStream({ session, channel: 0, stream: 0, link, logger: quiet }), (err) => err.code === 'TIMEOUT');
  const del = env.nvr.calls.find((c) => c.Method === 'DeleteObject');
  assert.equal(del?.ConnectionID, OBSERVED.connectId);
  assert.ok(!env.nvr.calls.some((c) => c.state), 'no Monitor.General without a sub-link');
});

test('a refused RegSubLink fails the stream before anything else is sent', async (t) => {
  const env = await setup(t, { recorder: { refuseRegSubLink: true } });
  const { session } = await registered(env);
  const link = autoConnectLink({ registry: env.subLinks, registrationId: 'NVR001', logger: quiet });
  await assert.rejects(openLiveStream({ session, channel: 0, stream: 0, link, logger: quiet }), /refused a video connection \(Error\)/);
  assert.deepEqual(env.nvr.calls.filter((c) => c.Method).map((c) => c.Method), ['AddObject']);
});

const get = (url) => new Promise((resolve, reject) => {
  const req = http.get(url, (res) => resolve({ res, req }));
  req.on('error', reject);
});

test('through the app (plaintext sub-links): Auto Connect recorders play with the flag on, at most 2 streams, one RegSubLink each', async (t) => {
  // Arrange
  const env = await setup(t);
  await registered(env);
  const store = { get: (id) => (id === REMOTE.id ? REMOTE : null) };
  const cpplusVideo = createCpplusVideo({ store, cpplus: env.sessions, subLinks: env.subLinks, subLinkTls: false, logger: quiet, startGapMs: 0, idleMs: 30, maxStreams: 2 });
  assert.equal(await cpplusVideo.start(), true);
  t.after(() => cpplusVideo.stop());
  assert.ok(cpplusVideo.servesRecorder(REMOTE));
  const urlOf = (streamId) => new URL(cpplusVideo.liveSource(REMOTE.id, streamId).slice('ffmpeg:'.length).split('#')[0]);
  // Act: two viewers start; the recorder sends a keyframe on each sub-link
  const first = get(urlOf('202'));
  await waitFor(() => env.nvr.subs.size === 1 && env.nvr.calls.some((c) => c.state === '1'));
  env.nvr.push(OBSERVED.connectId, video([1]));
  const a = await first;
  const second = get(urlOf('101'));
  await waitFor(() => env.nvr.subs.size === 2 && env.nvr.calls.filter((c) => c.state === '1').length === 2);
  env.nvr.push(String(Number(OBSERVED.connectId) + 1), video([1]));
  const b = await second;
  const third = await get(urlOf('301'));
  // Assert
  assert.equal(a.res.statusCode, 200);
  assert.equal(b.res.statusCode, 200);
  assert.equal(third.res.statusCode, 503, 'the per-recorder cap holds');
  third.res.resume();
  assert.equal(env.nvr.calls.filter((c) => c.ParameterName === REG_SUB_LINK).length, 2);
  // Leaving: both streams stop, each with state 0 then DeleteObject, one after the other
  a.req.destroy();
  b.req.destroy();
  await waitFor(() => env.nvr.calls.filter((c) => c.Method === 'DeleteObject').length === 2);
  const tail = env.nvr.calls.filter((c) => c.state === '0' || c.Method === 'DeleteObject').map((c) => c.state ?? c.ConnectionID);
  assert.equal(tail.length, 4);
  assert.deepEqual([tail[0], tail[2]], ['0', '0']);
});
