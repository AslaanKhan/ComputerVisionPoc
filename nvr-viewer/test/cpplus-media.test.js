// Live view over the private protocol against a fake recorder on a random loopback port.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connectDirect } from '../src/cpplus/session.js';
import { directSubChannel, openLiveStream } from '../src/cpplus/media.js';
import { bcPieces, cpavPacket, SESSION_ID, startMockRecorder } from './helpers/cpplus-mock.js';

const quiet = { info() {}, warn() {}, error() {} };

async function loggedIn(mock) {
  const session = await connectDirect({ host: '127.0.0.1', port: mock.port, timeoutMs: 3000, logger: quiet });
  await session.login('user', 'not-a-real-password');
  return session;
}

const waitFor = async (check, ms = 2000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
};

test('session.f4 matches replies by TransactionID and passes other f4 frames on as notifications', async (t) => {
  const mock = await startMockRecorder();
  const session = await loggedIn(mock);
  t.after(async () => { session.close(); await mock.close(); });
  const notices = [];
  session.on('f4', (f) => notices.push(f));
  // Act: two requests in flight at once
  const [a, b] = await Promise.all([
    session.f4({ Method: 'AddObject', ParameterName: 'Dahua.Device.Network.ControlConnection.Passive', ConnectProtocol: 0 }),
    session.f4({ Method: 'AddObject', ParameterName: 'Dahua.Device.Network.ControlConnection.Passive', ConnectProtocol: 0 }),
  ]);
  // Assert
  assert.equal(session.sessionId, SESSION_ID);
  assert.equal(session.triesLeft, 5);
  assert.notEqual(a.ConnectionID, b.ConnectionID);
  assert.equal(a.Method, 'AddObjectResponse');
  const ids = mock.calls.filter((c) => c.Method === 'AddObject').map((c) => c.TransactionID);
  assert.equal(new Set(ids).size, 2, 'each request has its own TransactionID');
  await session.f4({ Method: 'GetParameterNames', ParameterName: 'X' });
  assert.equal(notices[0]?.Method, 'Inform');
});

for (const secure of [true, false]) {
  test(`a live stream binds its media connection and delivers packets (${secure ? 'TLS' : 'plaintext'})`, async (t) => {
    // Arrange
    const mock = await startMockRecorder();
    const session = await loggedIn(mock);
    t.after(async () => { session.close(); await mock.close(); });
    const subChannel = directSubChannel({ host: '127.0.0.1', port: mock.port, secure });
    // Act
    const live = await openLiveStream({ session, channel: 2, stream: 1, subChannel, logger: quiet });
    const got = [];
    live.on('packet', (p) => got.push(p));
    const start = mock.calls.find((c) => c.ParameterName?.endsWith('Monitor.General'));
    const ack = mock.calls.find((c) => c.sub);
    mock.push(start.ConnectionID, bcPieces(Buffer.concat([cpavPacket({ frameNo: 1, data: Buffer.alloc(40_000, 3) }), cpavPacket({ type: 0xfc, frameNo: 2 })])));
    await waitFor(() => got.length === 2);
    live.stop();
    // Assert
    assert.equal(ack.SessionID, String(SESSION_ID));
    assert.equal(ack.ConnectionID, start.ConnectionID);
    assert.deepEqual([start.channel, start.state, start.stream], ['2', '1', '1']);
    assert.deepEqual(got.map((p) => p.frameNo), [1, 2]);
    await waitFor(() => mock.calls.some((c) => c.state === '0'));
    const stop = mock.calls.find((c) => c.state === '0');
    assert.equal(stop.ConnectionID, start.ConnectionID);
    assert.ok(live.closed);
  });
}

test('a refused media connection fails without starting the camera', async (t) => {
  const mock = await startMockRecorder({ refuseAck: true });
  const session = await loggedIn(mock);
  t.after(async () => { session.close(); await mock.close(); });
  await assert.rejects(openLiveStream({
    session, channel: 0, stream: 0, subChannel: directSubChannel({ host: '127.0.0.1', port: mock.port, secure: false }), logger: quiet,
  }), /refused the media connection/);
  assert.ok(!mock.calls.some((c) => c.ParameterName?.endsWith('Monitor.General')));
});

test('a refused start closes the media connection', async (t) => {
  const mock = await startMockRecorder({ refuseStart: true });
  const session = await loggedIn(mock);
  t.after(async () => { session.close(); await mock.close(); });
  await assert.rejects(openLiveStream({
    session, channel: 0, stream: 0, subChannel: directSubChannel({ host: '127.0.0.1', port: mock.port, secure: false }), logger: quiet,
  }), /did not start channel 1/);
  const id = mock.calls.find((c) => c.sub).ConnectionID;
  await waitFor(() => mock.sub(id)?.destroyed);
});

test('the stream ends when the session closes, and sends keepalives while it runs', async (t) => {
  const mock = await startMockRecorder();
  const session = await loggedIn(mock);
  t.after(async () => { session.close(); await mock.close(); });
  const live = await openLiveStream({
    session, channel: 0, stream: 1, subChannel: directSubChannel({ host: '127.0.0.1', port: mock.port }), keepaliveMs: 20, logger: quiet,
  });
  await waitFor(() => mock.keepalives() >= 2);
  const closed = once(live, 'close');
  mock.dropMains();
  const [err] = await closed;
  assert.match(err.message, /session closed/);
  assert.ok(!mock.calls.some((c) => c.state === '0'), 'no stop is sent on a dead session');
});

test('the stream ends when the recorder goes silent', async (t) => {
  const mock = await startMockRecorder();
  const session = await loggedIn(mock);
  t.after(async () => { session.close(); await mock.close(); });
  const live = await openLiveStream({
    session, channel: 0, stream: 0, subChannel: directSubChannel({ host: '127.0.0.1', port: mock.port, secure: false }),
    silenceMs: 50, keepaliveMs: 10_000, logger: quiet,
  });
  const [err] = await once(live, 'close');
  assert.match(err.message, /stopped sending/);
});

test('a media connection that cannot be dialled fails cleanly', async (t) => {
  const mock = await startMockRecorder();
  const session = await loggedIn(mock);
  t.after(async () => { session.close(); await mock.close(); });
  const failing = async () => { throw new Error('dial failed'); };
  await assert.rejects(openLiveStream({ session, channel: 0, stream: 0, subChannel: failing, logger: quiet }), /dial failed/);
});

test('streams started together are set up one after the other on the session', async (t) => {
  const mock = await startMockRecorder({ replyDelayMs: 15 });
  const session = await loggedIn(mock);
  t.after(async () => { session.close(); await mock.close(); });
  const open = (channel) => openLiveStream({
    session, channel, stream: 1, subChannel: directSubChannel({ host: '127.0.0.1', port: mock.port }), logger: quiet,
  });
  const [a, b] = await Promise.all([open(0), open(1)]);
  const steps = mock.calls.filter((c) => c.Method === 'AddObject' || (c.Method && c.state === '1')).map((c) => c.Method === 'AddObject' ? 'add' : `start${c.channel}`);
  assert.deepEqual(steps, ['add', 'start0', 'add', 'start1']);
  a.stop();
  b.stop();
});

test('a stop waits for the recorder to answer before closing the media connection', async (t) => {
  const mock = await startMockRecorder({ replyDelayMs: 60 });
  const session = await loggedIn(mock);
  t.after(async () => { session.close(); await mock.close(); });
  const live = await openLiveStream({ session, channel: 0, stream: 1, subChannel: directSubChannel({ host: '127.0.0.1', port: mock.port }), logger: quiet });
  const id = mock.calls.find((c) => c.sub).ConnectionID;
  const closed = once(live, 'close');
  live.stop();
  await closed; // readers learn at once
  assert.equal(mock.sub(id).destroyed, false, 'the media connection is still open while the stop is answered');
  await waitFor(() => mock.calls.some((c) => c.replied && c.state === '0'));
  await waitFor(() => mock.sub(id).destroyed);
});

test('streams stopped together are stopped one after the other, each answered before its connection closes', async (t) => {
  // Arrange
  const mock = await startMockRecorder({ replyDelayMs: 30 });
  const session = await loggedIn(mock);
  t.after(async () => { session.close(); await mock.close(); });
  const open = (channel) => openLiveStream({
    session, channel, stream: 1, subChannel: directSubChannel({ host: '127.0.0.1', port: mock.port }), logger: quiet,
  });
  const [a, b] = await Promise.all([open(0), open(1)]);
  // Act: both stop at the same moment (two tiles closed together).
  a.stop();
  b.stop();
  await Promise.all([a.finished, b.finished]);
  // Assert: stop 1, its answer, stop 2, its answer; never two stops outstanding.
  const stops = mock.calls.filter((c) => c.state === '0').map((c) => (c.Method ? `stop${c.channel}` : 'answered'));
  assert.deepEqual(stops, ['stop0', 'answered', 'stop1', 'answered']);
});
