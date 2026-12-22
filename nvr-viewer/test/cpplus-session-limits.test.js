// Review finding H1: a dialer must not be able to make the Auto Connect listener (or a CP Plus
// session) buffer without end, or hold a handshake open forever with a trickle of bytes.
// Everything here runs against the listener or fake recorders on 127.0.0.1 port 0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { createAutoConnectServer } from '../src/cpplus/autoconnect.js';
import { createSubLinkRegistry } from '../src/cpplus/sub-links.js';
import { connectDirect } from '../src/cpplus/session.js';
import { createFrameReader, MAX_SESSION_PAYLOAD } from '../src/cpplus/frame-reader.js';
import { MOCK_PIN, serverTls } from './helpers/cpplus-mock.js';
import { createDialInRecorder } from './helpers/cpplus-dialin-mock.js';
import { createCpplusManager } from '../src/cpplus/manager.js';

const quiet = { info() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listener(t, opts = {}) {
  const server = createAutoConnectServer({
    port: 0, host: '127.0.0.1', store: { list: () => [] }, sessions: { provide() {}, makeRoom: async () => true },
    subLinks: createSubLinkRegistry(), firstFrameWaitMs: 100, timeoutMs: 2000, logger: quiet, ...opts,
  });
  await server.start();
  t.after(() => server.stop());
  return server;
}

const dial = async (port) => {
  const socket = net.connect({ host: '127.0.0.1', port });
  socket.on('error', () => {});
  socket.resume(); // read what the listener sends, so its close is seen
  await once(socket, 'connect');
  return socket;
};

const closedWithin = (socket, ms) => new Promise((resolve) => {
  if (socket.destroyed) { resolve(true); return; }
  const timer = setTimeout(() => resolve(false), ms);
  socket.once('close', () => { clearTimeout(timer); resolve(true); });
});

const bigHeader = (cmd) => { const h = Buffer.alloc(32); h[0] = cmd; h.writeUInt32LE(0xfffffff0, 4); return h; };

test('pre-TLS: a header claiming a huge frame, then a flood, is cut off at once (was unbounded growth)', async (t) => {
  // Arrange: a silent dial, so the listener sends its preamble and reads the pre-TLS reply
  const server = await listener(t);
  const socket = await dial(server.port());
  await sleep(200);
  // Act
  socket.write(bigHeader(0xb4));
  let sent = 0;
  const chunk = Buffer.alloc(64 * 1024, 0x41);
  while (!socket.destroyed && sent < 40) { socket.write(chunk); sent += 1; await sleep(5); }
  // Assert
  assert.equal(await closedWithin(socket, 1000), true, 'the listener closed the connection');
  assert.ok(sent < 40, `closed after ${sent} chunks, before the flood ended`);
});

test('pre-TLS: more than a few KB of bytes that never make a reply is refused', async (t) => {
  const server = await listener(t);
  const socket = await dial(server.port());
  await sleep(200);
  // Small frames that are neither the reply nor complete: 32 KB of zero-length `b4` headers
  const junk = Buffer.alloc(32 * 1024, 0);
  for (let i = 0; i < junk.length; i += 32) junk[i] = 0xb4;
  socket.write(junk);
  assert.equal(await closedWithin(socket, 1000), true);
});

test('a trickle of bytes cannot hold a handshake open: there is an absolute deadline', async (t) => {
  // Arrange: idle timeout 400 ms, but a byte every 100 ms keeps an idle timer from firing
  const server = await listener(t, { timeoutMs: 400, handshakeMs: 700 });
  const socket = await dial(server.port());
  await sleep(150);
  const started = Date.now();
  const timer = setInterval(() => { if (!socket.destroyed) socket.write(Buffer.from([0])); }, 100);
  t.after(() => clearInterval(timer));
  // Act / Assert
  assert.equal(await closedWithin(socket, 2500), true, 'closed by the handshake deadline');
  assert.ok(Date.now() - started < 2000);
});

test('the listener caps unauthenticated handshakes per address and connections overall', async (t) => {
  // Arrange: at most 2 handshakes at once from one address
  const server = await listener(t, { maxHandshakesPerIp: 2 });
  const a = await dial(server.port());
  const b = await dial(server.port());
  await sleep(50);
  // Act
  const c = await dial(server.port());
  // Assert
  assert.equal(await closedWithin(c, 1000), true, 'the third handshake from one address is refused');
  assert.equal(a.destroyed || b.destroyed, false, 'the first two are still being served');
  a.destroy(); b.destroy();
  await sleep(50);
  const d = await dial(server.port());
  assert.equal(await closedWithin(d, 150), false, 'a place frees when a handshake ends');
  d.destroy();
});

test('the listener sets a ceiling on open connections', async (t) => {
  const server = await listener(t, { maxConnections: 1, maxHandshakesPerIp: 10 });
  const a = await dial(server.port());
  await sleep(30);
  const b = await dial(server.port());
  assert.equal(await closedWithin(b, 1000), true);
  assert.equal(a.destroyed, false);
  a.destroy();
});

test('dials from unknown addresses share one handshake budget, so a crowd cannot take every place', async (t) => {
  // Arrange: at most 2 sign-ins at once from addresses no recorder signed in from
  const server = await listener(t, { maxHandshakes: 2, maxHandshakesPerIp: 10 });
  const a = await dial(server.port());
  const b = await dial(server.port());
  await sleep(50);
  // Act
  const c = await dial(server.port());
  // Assert
  assert.equal(await closedWithin(c, 1000), true, 'the third unknown handshake is refused');
  assert.equal(a.destroyed || b.destroyed, false);
  a.destroy(); b.destroy();
});

test('an address a recorder signed in from keeps its own budget while unknown dials are at their limit', async (t) => {
  // Arrange: a recorder whose certificate is already approved signs in from 127.0.0.1
  const record = { id: 'c0ffee09', updatedAt: 't1', vendor: 'cpplus', host: '', registrationId: 'NVR001', username: 'u', password: 'p', tlsPin: MOCK_PIN };
  const sessions = createCpplusManager({ timeoutMs: 3000, logger: quiet });
  const server = createAutoConnectServer({
    port: 0, host: '127.0.0.1', store: { list: () => [record], get: () => record }, sessions, subLinks: createSubLinkRegistry(),
    firstFrameWaitMs: 100, timeoutMs: 3000, maxHandshakes: 1, logger: quiet,
  });
  await server.start();
  const recorder = createDialInRecorder({ port: server.port() });
  t.after(() => { recorder.close(); sessions.stop(); server.stop(); });
  await recorder.register();
  const until = Date.now() + 3000;
  while (!sessions.registeredSession('NVR001') && Date.now() < until) await sleep(10);
  assert.ok(sessions.registeredSession('NVR001'), 'the recorder signed in');
  // Act: more dials at once from that address than the unknown budget allows
  const a = await dial(server.port());
  const b = await dial(server.port());
  // Assert
  assert.equal(await closedWithin(b, 300), false, 'a known address is not held to the unknown budget');
  assert.equal(a.destroyed, false);
  a.destroy(); b.destroy();
});

/** A recorder (direct mode) that answers the preamble, does TLS, then sends `afterTls` for the realm request. */
async function oddRecorder(t, afterTls) {
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', () => {
      const reply = Buffer.alloc(32); reply[0] = 0xb0;
      socket.write(reply); // the preamble's reply
      const secure = serverTls(socket);
      secure.on('error', () => {});
      secure.once('data', () => afterTls(secure));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return server.address().port;
}

test('after TLS: a frame header claiming more than the session maximum fails the session at once', async (t) => {
  // Arrange: the "recorder" answers the realm request with a header claiming ~4 GB, then floods
  let flooded = 0;
  const port = await oddRecorder(t, (secure) => {
    secure.write(bigHeader(0xb0));
    const timer = setInterval(() => {
      if (secure.destroyed || flooded > 200) { clearInterval(timer); return; }
      flooded += 1;
      secure.write(Buffer.alloc(64 * 1024));
    }, 2);
  });
  const session = await connectDirect({ host: '127.0.0.1', port, timeoutMs: 3000, logger: quiet });
  const started = Date.now();
  // Act / Assert
  await assert.rejects(session.login('u', 'not-a-real-password'), (err) => err.code === 'BAD_RESPONSE');
  assert.ok(Date.now() - started < 1000, 'failed at the header, not at a timeout');
  assert.equal(session.closed, true);
});

test('the frame reader splits frames across chunks, keeps the rest, and refuses oversized lengths', () => {
  const reader = createFrameReader({ maxPayload: 16 });
  const frame = (cmd, body) => { const h = Buffer.alloc(32); h[0] = cmd; h.writeUInt32LE(body.length, 4); return Buffer.concat([h, body]); };
  const two = Buffer.concat([frame(0xf6, Buffer.from('hello')), frame(0xf4, Buffer.from('abc'))]);
  // One byte at a time: no frame until it is whole
  const got = [];
  for (const byte of two.subarray(0, 40)) got.push(...reader.push(Buffer.from([byte])));
  assert.equal(got.length, 1);
  assert.equal(got[0].payload.toString(), 'hello');
  got.push(...reader.push(two.subarray(40)));
  assert.deepEqual(got.map((f) => f.payload.toString()), ['hello', 'abc']);
  assert.equal(reader.buffered, 0);
  assert.throws(() => reader.push(frame(0xf6, Buffer.alloc(17))), (err) => err.code === 'BAD_RESPONSE');
  assert.ok(MAX_SESSION_PAYLOAD >= 64 * 1024 && MAX_SESSION_PAYLOAD <= 4 * 1024 * 1024);
});

test('the frame reader copies a big frame once, not once per chunk', () => {
  const reader = createFrameReader({ maxPayload: MAX_SESSION_PAYLOAD });
  const body = Buffer.alloc(512 * 1024, 7);
  const header = Buffer.alloc(32); header[0] = 0xf6; header.writeUInt32LE(body.length, 4);
  const whole = Buffer.concat([header, body]);
  const started = process.hrtime.bigint();
  let frames = [];
  for (let i = 0; i < whole.length; i += 64) frames = frames.concat(reader.push(whole.subarray(i, i + 64)));
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(frames.length, 1);
  assert.equal(frames[0].payload.length, body.length);
  assert.ok(ms < 500, `8192 small chunks took ${ms.toFixed(0)} ms`);
});
