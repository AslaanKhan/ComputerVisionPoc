// Review finding H2: a dialer that knows a recorder's Registration ID must not be able to take
// over its Auto Connect session. The recorder's TLS certificate is pinned on first use (and the
// login is only sent to a matching certificate), and a healthy session is never evicted by a
// new registration; a dead one still gives way to the recorder's redial.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createAutoConnectServer } from '../src/cpplus/autoconnect.js';
import { createCpplusManager } from '../src/cpplus/manager.js';
import { createSubLinkRegistry } from '../src/cpplus/sub-links.js';
import { validateNvrInput } from '../src/validation.js';
import { createStore } from '../src/store.js';
import { createDialInRecorder } from './helpers/cpplus-dialin-mock.js';

const REMOTE = Object.freeze({
  id: 'c0ffee02', updatedAt: 't1', vendor: 'cpplus', host: '', registrationId: 'NVR001', username: 'u', password: 'not-a-real-password',
});
const OTHER_PIN = 'ab'.repeat(32);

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
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** A small in-memory recorder store with the pin write the listener uses. */
function memoryStore(record) {
  let nvr = record;
  return {
    list: () => [nvr],
    get: (id) => (id === nvr.id ? nvr : null),
    pins: [],
    async pinTls(id, fingerprint) { this.pins.push(fingerprint); if (id === nvr.id) nvr = { ...nvr, tlsPin: fingerprint }; return nvr; },
    current: () => nvr,
  };
}

async function setup(t, { record = REMOTE, probeMs = 300, video = true } = {}) {
  const warnings = [];
  const logger = { info() {}, warn: (m) => warnings.push(m), error() {} };
  const sessions = createCpplusManager({ timeoutMs: 3000, logger });
  const store = memoryStore(record);
  const listener = createAutoConnectServer({
    port: 0, host: '127.0.0.1', store, sessions, subLinks: video ? createSubLinkRegistry() : null,
    firstFrameWaitMs: 100, timeoutMs: 3000, probeMs, logger,
  });
  await listener.start();
  const nvr = createDialInRecorder({ port: listener.port() });
  t.after(() => { nvr.close(); sessions.stop(); listener.stop(); });
  return { sessions, store, nvr, warnings };
}

test('the first login pins the recorder certificate (SHA-256) to its record', async (t) => {
  const env = await setup(t);
  await env.nvr.register();
  await waitFor(() => env.sessions.registeredSession('NVR001'));
  const session = env.sessions.registeredSession('NVR001');
  await waitFor(() => env.store.pins.length === 1);
  assert.match(session.peerFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(env.store.current().tlsPin, session.peerFingerprint);
});

test('a different certificate is refused before the login is sent, and logged plainly', async (t) => {
  // Arrange: the record is pinned to another certificate
  const env = await setup(t, { record: { ...REMOTE, tlsPin: OTHER_PIN } });
  // Act
  const { socket } = await env.nvr.register();
  await closedSoon(socket);
  // Assert
  assert.equal(env.nvr.loginFrames(), 0, 'no realm request, no login hash');
  assert.equal(env.sessions.registeredSession('NVR001'), null);
  assert.ok(env.warnings.some((w) => /certificate/i.test(w) && /tlsPin/.test(w)), env.warnings.join('\n'));
  assert.equal(env.store.current().tlsPin, OTHER_PIN, 'the pin is not replaced');
});

test('a matching pin logs in as before, and a stale first dial before the real one is still tolerated', async (t) => {
  const first = await setup(t);
  await first.nvr.register();
  await waitFor(() => first.store.pins.length === 1);
  const pin = first.store.current().tlsPin;
  const env = await setup(t, { record: { ...REMOTE, tlsPin: pin } });
  await env.nvr.register({ dropAfterPreamble: true });
  await env.nvr.register();
  await waitFor(() => env.sessions.registeredSession('NVR001'));
  assert.equal(env.store.pins.length, 0, 'nothing to pin again');
});

test('a new registration does not evict a healthy session', async (t) => {
  // Arrange
  const env = await setup(t);
  await env.nvr.register();
  await waitFor(() => env.sessions.registeredSession('NVR001'));
  const healthy = env.sessions.registeredSession('NVR001');
  // Act: a second dial with the same ID (and, here, the same certificate)
  const { socket } = await env.nvr.register();
  await closedSoon(socket);
  // Assert
  assert.equal(env.sessions.registeredSession('NVR001'), healthy);
  assert.equal(healthy.closed, false);
  assert.ok(env.warnings.some((w) => /already connected/i.test(w)), env.warnings.join('\n'));
  assert.equal(env.nvr.loginFrames(), 2, 'the second dial got no login (realm + login of the first only)');
});

test('a redial replaces a session that stopped answering', async (t) => {
  // Arrange: the first connection goes deaf (a dead path the recorder gave up on)
  const env = await setup(t, { probeMs: 200 });
  const first = await env.nvr.register();
  await waitFor(() => env.sessions.registeredSession('NVR001'));
  const old = env.sessions.registeredSession('NVR001');
  first.socket.pause();
  // Act
  await env.nvr.register();
  await waitFor(() => env.sessions.registeredSession('NVR001') && env.sessions.registeredSession('NVR001') !== old);
  // Assert
  assert.equal(old.closed, true);
  assert.equal(env.sessions.registeredSession('NVR001').closed, false);
});

test('manager.provide refuses to replace a live session; a closed one is replaced', async () => {
  const manager = createCpplusManager({ logger: { info() {}, warn() {}, error() {} } });
  const fake = () => Object.assign(new EventEmitter(), { closed: false, close() { this.closed = true; this.emit('close'); } });
  const a = fake();
  const b = fake();
  assert.equal(manager.provide('X', a), true);
  assert.equal(manager.provide('X', b), false);
  assert.equal(a.closed, false);
  a.close();
  assert.equal(manager.provide('X', b), true);
  assert.equal(manager.registeredSession('X'), b);
});

test('validation: tlsPin is optional, normalised, and "" clears it', () => {
  const base = { registrationId: 'NVR001', vendor: 'cpplus', username: 'u', password: 'p' };
  assert.equal('tlsPin' in validateNvrInput(base).value, false);
  const colons = OTHER_PIN.toUpperCase().match(/../g).join(':');
  assert.equal(validateNvrInput({ ...base, tlsPin: colons }).value.tlsPin, OTHER_PIN);
  assert.equal(validateNvrInput({ ...base, tlsPin: '' }).value.tlsPin, '');
  assert.equal(validateNvrInput({ ...base, tlsPin: 'abc' }).ok, false);
});

test('store: the pin survives edits of the same recorder, is cleared with "", and is dropped with a new ID', async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), 'nvr-pin-')), 'nvrs.json');
  const store = await createStore(file);
  const base = validateNvrInput({ registrationId: 'NVR001', vendor: 'cpplus', username: 'u', password: 'p' }).value;
  const added = await store.add(base);
  const pinned = await store.pinTls(added.id, OTHER_PIN);
  assert.equal(pinned.tlsPin, OTHER_PIN);
  assert.equal(pinned.updatedAt, added.updatedAt, 'pinning does not version the record');
  assert.equal((await createStore(file)).get(added.id).tlsPin, OTHER_PIN, 'persisted');
  assert.equal((await store.update(added.id, { ...base, name: 'Shop' })).tlsPin, OTHER_PIN, 'an edit keeps it');
  assert.equal((await store.update(added.id, { ...base, tlsPin: '' })).tlsPin, '', 'cleared on request');
  await store.pinTls(added.id, OTHER_PIN);
  assert.equal((await store.update(added.id, { ...base, registrationId: 'NVR002' })).tlsPin, undefined, 'a new ID is a new recorder');
  assert.equal(await store.pinTls('ffffffff', OTHER_PIN), null);
});
