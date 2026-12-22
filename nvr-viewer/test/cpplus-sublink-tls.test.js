// Encrypted Auto Connect sub-links (E-V6, investigation/video-options.md §10): plaintext
// AckSubChannel Encrypt:1, exactly one plaintext OK, then TLS 1.2 with us as the client, the
// certificate checked against the main session and the stored pin, and only then
// Monitor.General. Against a fake recorder that dials in on a random loopback port.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createAutoConnectServer } from '../src/cpplus/autoconnect.js';
import { createCpplusManager } from '../src/cpplus/manager.js';
import { openLiveStream } from '../src/cpplus/media.js';
import { autoConnectLink, createSubLinkRegistry } from '../src/cpplus/sub-links.js';
import { createCpplusVideo } from '../src/cpplus/live-video.js';
import { createLogLimiter } from '../src/cpplus/log-limit.js';
import { bcPieces, cpavPacket, MOCK_PIN, OTHER_IDENTITY, pinOf, SESSION_ID } from './helpers/cpplus-mock.js';
import { createDialInRecorder, OBSERVED } from './helpers/cpplus-dialin-mock.js';

const REMOTE = Object.freeze({
  id: 'c0ffee03', updatedAt: 't1', vendor: 'cpplus', host: '', registrationId: 'NVR001',
  username: 'u', password: 'not-a-real-password', tlsPin: MOCK_PIN,
});
const ACK = 'Dahua.Device.Network.ControlConnection.AckSubChannel';

const waitFor = async (check, ms = 3000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
};

const capture = () => {
  const warnings = [];
  return { warnings, logger: { info() {}, warn: (m) => warnings.push(m), error() {} } };
};

/** Listener + manager + registry on port 0 (loopback), a registered fake recorder and its session. */
async function setup(t, { recorder = {}, record = REMOTE } = {}) {
  const { warnings, logger } = capture();
  const sessions = createCpplusManager({ timeoutMs: 3000, logger });
  const subLinks = createSubLinkRegistry({ waitMs: 2000 });
  const listener = createAutoConnectServer({
    port: 0, host: '127.0.0.1', store: { list: () => [record] }, sessions, subLinks, firstFrameWaitMs: 300, timeoutMs: 3000, logger,
  });
  await listener.start();
  const nvr = createDialInRecorder({ port: listener.port(), ...recorder });
  t.after(() => { nvr.close(); sessions.stop(); listener.stop(); });
  await nvr.register();
  await waitFor(() => sessions.registeredSession('NVR001'));
  return { sessions, subLinks, nvr, warnings, logger, session: sessions.registeredSession('NVR001') };
}

const encryptedLink = (env, { pin = MOCK_PIN, ...rest } = {}) => autoConnectLink({
  registry: env.subLinks, registrationId: 'NVR001', logger: env.logger,
  encryption: { pinned: () => pin, ackWaitMs: 300, tlsWaitMs: 300, ...rest },
});

const video = (frames) => bcPieces(Buffer.concat(frames.map((frameNo) => cpavPacket({ frameNo }))));
const controlSteps = (nvr) => nvr.calls.filter((c) => c.Method && !c.sub)
  .map((c) => `${c.Method} ${c.ParameterName.split('.').pop()} ${c.state ?? ''}`.trim());

test('encrypted sub-link: plaintext Encrypt:1 ack, TLS as client, then Monitor.General, video and keepalives inside TLS', async (t) => {
  // Arrange
  const env = await setup(t);
  // Act
  const live = await openLiveStream({ session: env.session, channel: 1, stream: 1, link: encryptedLink(env), keepaliveMs: 40, logger: env.logger });
  const got = [];
  live.on('packet', (p) => got.push(p.frameNo));
  env.nvr.push(OBSERVED.connectId, video([1, 2, 3]));
  await waitFor(() => got.length === 3 && env.nvr.calls.some((c) => c.keepalive));
  live.stop();
  await live.finished;
  await waitFor(() => env.nvr.subs.get(OBSERVED.connectId).closed);
  // Assert: the observed order: ack (plaintext), TLS up, then Monitor.General
  const sub = env.nvr.subs.get(OBSERVED.connectId);
  assert.equal(sub.encrypted && sub.secured, true);
  assert.equal(sub.gotPreamble, false, 'no preamble on the sub-link');
  const ackAt = env.nvr.calls.findIndex((c) => c.ParameterName === ACK);
  const tlsAt = env.nvr.calls.findIndex((c) => c.tlsUp);
  const startAt = env.nvr.calls.findIndex((c) => c.state === '1');
  assert.ok(ackAt >= 0 && ackAt < tlsAt && tlsAt < startAt, `order ack ${ackAt} < tls ${tlsAt} < start ${startAt}`);
  const ack = env.nvr.calls[ackAt];
  assert.deepEqual([ack.tls, ack.SessionID, ack.ConnectionID, ack.Encrypt], [false, String(SESSION_ID), OBSERVED.connectId, '1']);
  assert.ok(env.nvr.calls.filter((c) => c.keepalive).every((c) => c.tls), 'keepalives travel inside TLS');
  assert.deepEqual(controlSteps(env.nvr), ['AddObject Port', 'GetParameterNames General 1', 'GetParameterNames General 0', 'DeleteObject Passive']);
  assert.deepEqual(got, [1, 2, 3]);
  assert.deepEqual(env.warnings, []);
});

/** A start that must be refused: no Monitor.General, the ConnectID released, the sub-link closed. */
async function assertRefused(env, link, pattern) {
  await assert.rejects(openLiveStream({ session: env.session, channel: 0, stream: 0, link, logger: env.logger }), pattern);
  await waitFor(() => env.nvr.calls.some((c) => c.Method === 'DeleteObject'));
  await waitFor(() => env.nvr.subs.get(OBSERVED.connectId)?.closed);
  assert.ok(!env.nvr.calls.some((c) => c.state), 'no Monitor.General');
  assert.equal(env.nvr.calls.find((c) => c.Method === 'DeleteObject').ConnectionID, OBSERVED.connectId);
}

test('a sub-link certificate other than the main session\'s is refused, released and logged once a minute', async (t) => {
  const env = await setup(t, { recorder: { subLink: { identity: OTHER_IDENTITY } } });
  const limiter = createLogLimiter();
  await assertRefused(env, encryptedLink(env, { limiter }), /certificate/);
  await assertRefused(env, encryptedLink(env, { limiter }), /certificate/);
  assert.equal(env.warnings.filter((w) => /certificate/.test(w)).length, 1, 'rate-limited');
  assert.ok(!env.warnings.some((w) => w.includes('not-a-real-password')));
});

test('a sub-link whose certificate matches the session but not the stored pin is refused', async (t) => {
  const env = await setup(t);
  await assertRefused(env, encryptedLink(env, { pin: pinOf(OTHER_IDENTITY.cert) }), /certificate/);
});

test('with the stored pin forgotten, the encrypted sub-link is refused', async (t) => {
  // The main session signed in with the approved certificate; then the admin forgot it.
  const env = await setup(t);
  await assertRefused(env, encryptedLink(env, { pin: '' }), /certificate/);
});

for (const [ack, pattern] of [
  ['error', /refused the encrypted video connection \(Error\)/],
  ['extra', /more than one answer/],
  ['silent', /No answer from the recorder/],
  ['tls-first', /expected answer/],
]) {
  test(`an AckSubChannel answer "${ack}" stops the encrypted sub-link before TLS`, async (t) => {
    const env = await setup(t, { recorder: { subLink: { ack } } });
    await assertRefused(env, encryptedLink(env), pattern);
    assert.equal(env.nvr.subs.get(OBSERVED.connectId).secured, false);
  });
}

test('a TLS handshake that does not finish in time is refused and released', async (t) => {
  const env = await setup(t, { recorder: { subLink: { stallTls: true } } });
  await assertRefused(env, encryptedLink(env), /TLS/);
});

test('a running encrypted stream whose sub-link drops still stops in order: state 0, then DeleteObject', async (t) => {
  // Arrange
  const env = await setup(t);
  const live = await openLiveStream({ session: env.session, channel: 1, stream: 1, link: encryptedLink(env), logger: env.logger });
  const ended = new Promise((resolve) => live.once('close', resolve));
  // Act: the recorder's side of the TLS link fails
  env.nvr.subs.get(OBSERVED.connectId).stream.destroy(new Error('boom'));
  const err = await ended;
  await live.finished;
  // Assert
  assert.ok(err instanceof Error);
  assert.deepEqual(controlSteps(env.nvr), ['AddObject Port', 'GetParameterNames General 1', 'GetParameterNames General 0', 'DeleteObject Passive']);
});

const get = (url) => new Promise((resolve, reject) => {
  const req = http.get(url, (res) => resolve({ res, req }));
  req.on('error', reject);
});

/** One viewer through the app; returns the recorder's view of the sub-link. */
async function viewThroughApp(t, env, record, opts) {
  const store = { get: (id) => (id === record.id ? record : null) };
  const cpplusVideo = createCpplusVideo({ store, cpplus: env.sessions, subLinks: env.subLinks, logger: env.logger, startGapMs: 0, idleMs: 30, ...opts });
  assert.equal(await cpplusVideo.start(), true);
  t.after(() => cpplusVideo.stop());
  const url = new URL(cpplusVideo.liveSource(record.id, '202').slice('ffmpeg:'.length).split('#')[0]);
  const pending = get(url);
  await waitFor(() => env.nvr.calls.some((c) => c.state === '1'));
  env.nvr.push(OBSERVED.connectId, video([1]));
  const { res, req } = await pending;
  res.resume();
  req.destroy();
  await waitFor(() => env.nvr.calls.some((c) => c.Method === 'DeleteObject'));
  return { status: res.statusCode, sub: env.nvr.subs.get(OBSERVED.connectId), ack: env.nvr.calls.find((c) => c.ParameterName === ACK) };
}

test('through the app the sub-link is encrypted by default, checked against the record\'s pin', async (t) => {
  const env = await setup(t);
  const { status, sub, ack } = await viewThroughApp(t, env, REMOTE, {});
  assert.equal(status, 200);
  assert.equal(ack.Encrypt, '1');
  assert.equal(sub.secured, true);
});

test('through the app with subLinkTls off (NVR_APP_CPPLUS_SUBLINK_TLS=0) the sub-link stays plaintext', async (t) => {
  const env = await setup(t);
  const { status, sub, ack } = await viewThroughApp(t, env, REMOTE, { subLinkTls: false });
  assert.equal(status, 200);
  assert.equal(ack.Encrypt, '0');
  assert.equal(sub.encrypted, false);
});
