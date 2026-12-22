// Review finding H2: a dialer that knows a recorder's Registration ID must not be able to take
// over its Auto Connect session. The login is only sent to a certificate the admin approved
// (security review 2026-12-22 HIGH-1: no trust on first use; an unapproved certificate waits on
// the record for approval), and a healthy session is never evicted by a new registration; a
// dead one still gives way to the recorder's redial.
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
import { MOCK_PIN } from './helpers/cpplus-mock.js';

const REMOTE = Object.freeze({
  id: 'c0ffee02', updatedAt: 't1', vendor: 'cpplus', host: '', registrationId: 'NVR001', username: 'u', password: 'not-a-real-password',
});
const OTHER_PIN = 'ab'.repeat(32);
/** The same recorder with the mock's certificate already approved. */
const APPROVED = Object.freeze({ ...REMOTE, tlsPin: MOCK_PIN });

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
    async noteWaitingCertificate(id, seen) {
      if (id === nvr.id && !nvr.tlsPin) nvr = { ...nvr, tlsWaiting: [...(nvr.tlsWaiting ?? []), seen] };
      return nvr;
    },
    current: () => nvr,
  };
}

async function setup(t, { record = APPROVED, probeMs = 300, video = true } = {}) {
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

test('a first sign-in gets no login: its certificate and address wait on the record for approval', async (t) => {
  // Arrange: a recorder saved with no approved certificate
  const env = await setup(t, { record: REMOTE });
  // Act
  const { socket } = await env.nvr.register();
  await closedSoon(socket);
  // Assert
  assert.equal(env.nvr.loginFrames(), 0, 'no realm request, no login hash for an unapproved certificate');
  assert.equal(env.sessions.registeredSession('NVR001'), null);
  assert.equal(env.store.pins.length, 0, 'nothing is pinned without the admin');
  const [waiting] = env.store.current().tlsWaiting;
  assert.equal(waiting.fingerprint, MOCK_PIN);
  assert.equal(waiting.ip, '127.0.0.1');
  assert.ok(env.warnings.some((w) => /waiting for its certificate to be approved/.test(w)), env.warnings.join('\n'));
});

test('once the admin approves the certificate, the next dial signs in', async (t) => {
  const env = await setup(t, { record: REMOTE });
  const { socket } = await env.nvr.register();
  await closedSoon(socket);
  // Act: the admin approves what waited
  await env.store.pinTls(REMOTE.id, env.store.current().tlsWaiting[0].fingerprint);
  await env.nvr.register();
  // Assert
  await waitFor(() => env.sessions.registeredSession('NVR001'));
  assert.equal(env.sessions.registeredSession('NVR001').peerFingerprint, MOCK_PIN);
});

test('unknown IDs, unapproved and wrong certificates are all closed before any login, alike', async (t) => {
  const outcomes = [];
  for (const record of [{ ...REMOTE, registrationId: 'SOMEONE-ELSE' }, REMOTE, { ...REMOTE, tlsPin: OTHER_PIN }]) {
    const env = await setup(t, { record });
    const { socket } = await env.nvr.register();
    await closedSoon(socket);
    outcomes.push({ logins: env.nvr.loginFrames(), session: env.sessions.registeredSession('NVR001') });
  }
  assert.deepEqual(outcomes, Array(3).fill({ logins: 0, session: null }));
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
  assert.ok(env.warnings.some((w) => /different TLS certificate/i.test(w) && /Forget certificate/.test(w)), env.warnings.join('\n'));
  assert.equal(env.store.current().tlsPin, OTHER_PIN, 'the pin is not replaced');
});

test('an approved certificate logs in as before, and a stale first dial before the real one is still tolerated', async (t) => {
  const env = await setup(t, { record: APPROVED });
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

test('store: a waiting certificate is noted with its address, repeats are counted, and approval clears the list', async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), 'nvr-wait-')), 'nvrs.json');
  const store = await createStore(file);
  const base = validateNvrInput({ registrationId: 'NVR001', vendor: 'cpplus', username: 'u', password: 'p' }).value;
  const added = await store.add(base);
  const t0 = 1_700_000_000_000;

  await store.noteWaitingCertificate(added.id, { fingerprint: MOCK_PIN, ip: '198.51.100.7', at: t0 });
  await store.noteWaitingCertificate(added.id, { fingerprint: MOCK_PIN, ip: '198.51.100.7', at: t0 + 5_000 });
  let saved = store.get(added.id);
  assert.equal(saved.tlsWaiting.length, 1);
  assert.equal(saved.tlsWaiting[0].attempts, 1, 'a quick repeat from the same address is not written again');
  await store.noteWaitingCertificate(added.id, { fingerprint: MOCK_PIN, ip: '198.51.100.7', at: t0 + 61_000 });
  saved = store.get(added.id);
  assert.equal(saved.tlsWaiting[0].attempts, 2);
  assert.equal(saved.updatedAt, added.updatedAt, 'noting a certificate does not version the record');

  for (const [i, fp] of ['11', '22', '33'].entries()) {
    await store.noteWaitingCertificate(added.id, { fingerprint: fp.repeat(32), ip: '203.0.113.9', at: t0 + 100_000 + i });
  }
  saved = store.get(added.id);
  assert.equal(saved.tlsWaiting.length, 3, 'only the latest few certificates are kept');
  assert.equal(saved.tlsWaiting.some((w) => w.fingerprint === MOCK_PIN), false);
  assert.equal((await createStore(file)).get(added.id).tlsWaiting.length, 3, 'persisted');

  const edited = await store.update(added.id, { ...base, name: 'Shop' });
  assert.equal(edited.tlsWaiting.length, 3, 'an edit keeps the list');
  const approved = await store.pinTls(added.id, '33'.repeat(32));
  assert.equal(approved.tlsWaiting, undefined, 'approval clears the waiting list');
  await store.noteWaitingCertificate(added.id, { fingerprint: OTHER_PIN, ip: '203.0.113.9', at: t0 + 200_000 });
  assert.equal(store.get(added.id).tlsWaiting, undefined, 'a recorder with an approved certificate collects no others');

  const forgotten = await store.forgetCertificate(added.id);
  assert.equal(forgotten.tlsPin, '');
  assert.equal(forgotten.updatedAt, edited.updatedAt, 'forgetting does not version the record');
  assert.equal(await store.noteWaitingCertificate('ffffffff', { fingerprint: OTHER_PIN, ip: 'x', at: t0 }), null);
});
