// Auto Connect: telling the recorder's main registration from a video sub-link by its first
// frame, and matching sub-links to the streams waiting for them. Fixtures are the real bytes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { classifyFirstFrame, readFirstFrame } from '../src/cpplus/dial-in.js';
import { createSubLinkRegistry } from '../src/cpplus/sub-links.js';
import { OBSERVED, registrationFrame } from './helpers/cpplus-dialin-mock.js';

test('the real main registration (bytes 24..27 = 0) is a main registration', () => {
  assert.deepEqual({ ...classifyFirstFrame(OBSERVED.mainRegistration) }, { kind: 'main' });
});

test('the real sub-link frame carries ConnectID 5904037, channel byte 1 and the device id', () => {
  assert.deepEqual({ ...classifyFirstFrame(OBSERVED.subLinkRegistration) },
    { kind: 'sub', connectId: '5904037', channel: 1, registrationId: 'NVR001' });
});

test('a frame still arriving is incomplete; other first frames are unknown', () => {
  assert.equal(classifyFirstFrame(OBSERVED.subLinkRegistration.subarray(0, 20)).kind, 'incomplete');
  assert.equal(classifyFirstFrame(OBSERVED.subLinkRegistration.subarray(0, 60)).kind, 'incomplete');
  const preamble = Buffer.from('ae07006000000000000000000000000000000000000000000402000100002b00', 'hex');
  assert.equal(classifyFirstFrame(preamble).kind, 'unknown');
  const huge = Buffer.from(OBSERVED.mainRegistration);
  huge.writeUInt32LE(1_000_000, 4);
  assert.match(classifyFirstFrame(huge).reason, /too long/);
  const otherType = Buffer.from(OBSERVED.subLinkRegistration);
  otherType[8] = 2;
  assert.equal(classifyFirstFrame(otherType).kind, 'unknown');
});

test('a sub-link frame for another device and ConnectID classifies with them', () => {
  const frame = registrationFrame({ id: 'SITE-7', connectId: 0xfffffffe, channel: 3 });
  assert.deepEqual({ ...classifyFirstFrame(frame) }, { kind: 'sub', connectId: '4294967294', channel: 3, registrationId: 'SITE-7' });
});

async function socketPair(t) {
  const server = net.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const accepted = new Promise((r) => server.once('connection', r));
  const client = net.connect({ host: '127.0.0.1', port: server.address().port });
  const inbound = await accepted;
  t.after(() => { client.destroy(); inbound.destroy(); server.close(); });
  return { client, inbound };
}

test('readFirstFrame waits for a whole frame sent in pieces and leaves later bytes unread', async (t) => {
  const { client, inbound } = await socketPair(t);
  const reading = readFirstFrame(inbound, 1000);
  client.write(OBSERVED.subLinkRegistration.subarray(0, 10));
  setTimeout(() => client.write(OBSERVED.subLinkRegistration.subarray(10)), 20);
  const { first, bytes } = await reading;
  assert.equal(first.kind, 'sub');
  assert.equal(bytes.length, 95);
  assert.equal(inbound.listenerCount('data'), 0, 'no reader left behind');
});

test('readFirstFrame reports a silent dial, a garbage start, and a closed one', async (t) => {
  const silent = await socketPair(t);
  assert.equal((await readFirstFrame(silent.inbound, 50)).first.kind, 'silent');
  const partial = await socketPair(t);
  const reading = readFirstFrame(partial.inbound, 80);
  partial.client.write(Buffer.from([0xb4, 0, 0]));
  assert.equal((await reading).first.kind, 'unknown');
  const closing = await socketPair(t);
  const closed = readFirstFrame(closing.inbound, 1000);
  closing.client.destroy();
  assert.equal((await closed).first.kind, 'closed');
});

const fakeSocket = (address = '::ffff:192.0.2.5') => Object.assign(new EventEmitter(), { remoteAddress: address });

test('the registry hands a sub-link to the stream waiting for that recorder and ConnectID', async () => {
  const registry = createSubLinkRegistry({ waitMs: 1000 });
  const waiting = registry.expect({ registrationId: 'NVR001', connectId: '5904037', remoteAddress: '192.0.2.5' });
  assert.equal(registry.pending, 1);
  assert.equal(registry.offer({ registrationId: 'OTHER', connectId: '5904037', socket: fakeSocket() }), 'unexpected');
  assert.equal(registry.offer({ registrationId: 'NVR001', connectId: '1', socket: fakeSocket() }), 'unexpected');
  assert.equal(registry.offer({ registrationId: 'NVR001', connectId: '5904037', socket: fakeSocket('198.51.100.9') }), 'wrong-address');
  const socket = fakeSocket();
  assert.equal(registry.offer({ registrationId: 'NVR001', connectId: '5904037', socket }), 'taken');
  assert.equal(await waiting, socket);
  assert.equal(registry.pending, 0);
  assert.equal(registry.offer({ registrationId: 'NVR001', connectId: '5904037', socket: fakeSocket() }), 'unexpected', 'only once');
});

test('a sub-link that comes too late is not taken; the stream was told it timed out', async () => {
  const registry = createSubLinkRegistry({ waitMs: 30 });
  await assert.rejects(registry.expect({ registrationId: 'NVR001', connectId: '7', remoteAddress: '192.0.2.5' }), (err) => err.code === 'TIMEOUT');
  assert.equal(registry.pending, 0);
  assert.equal(registry.offer({ registrationId: 'NVR001', connectId: '7', socket: fakeSocket() }), 'unexpected');
});

test('a second wait for the same ConnectID replaces the first', async () => {
  const registry = createSubLinkRegistry({ waitMs: 1000 });
  const first = registry.expect({ registrationId: 'NVR001', connectId: '9', remoteAddress: '203.0.113.1' });
  const second = registry.expect({ registrationId: 'NVR001', connectId: '9', remoteAddress: '203.0.113.1' });
  await assert.rejects(first, /newer/);
  const socket = fakeSocket('203.0.113.1');
  assert.equal(registry.offer({ registrationId: 'NVR001', connectId: '9', socket }), 'taken');
  assert.equal(await second, socket);
});
