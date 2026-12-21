import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isIsupRecorder, validateNvrInput } from '../src/validation.js';
import { createStore, toPublic } from '../src/store.js';
import { createIsupGateway } from '../src/isup/gateway.js';
import { createIsupKeySync, notifyOnChange } from '../src/isup/key-sync.js';
import { createApp } from '../src/app.js';
import { createNvrService } from '../src/nvr-service.js';
import { CONFIG } from '../src/config.js';

// A Hikvision recorder at another site: it dials in over ISUP and proves itself with its ISUP key.
const HIK_REMOTE = Object.freeze({ vendor: 'hikvision', registrationId: 'J13218363', isupKey: 'Office-Key-2026' });

test('a Hikvision recorder at another site needs no user name or password', () => {
  // Act
  const result = validateNvrInput(HIK_REMOTE);

  // Assert
  assert.ok(result.ok, JSON.stringify(result.errors));
  assert.equal(result.value.username, '');
  assert.equal(result.value.password, '');
  assert.equal(result.value.isupKey, 'Office-Key-2026');
  assert.equal(isIsupRecorder(result.value), true);
});

test('a login typed for an ISUP recorder is not stored', () => {
  const result = validateNvrInput({ ...HIK_REMOTE, username: 'admin', password: 'secret' });
  assert.ok(result.ok);
  assert.equal(result.value.username, '');
  assert.equal(result.value.password, '');
});

test('the ISUP key is 8-32 visible characters, with no spaces', () => {
  for (const isupKey of ['short', 'has a space', 'x'.repeat(33), 'tab\tkey123']) {
    const result = validateNvrInput({ ...HIK_REMOTE, isupKey });
    assert.equal(result.ok, false, isupKey);
    assert.match(result.errors.join('\n'), /isupKey:/, isupKey);
  }
  assert.ok(validateNvrInput({ ...HIK_REMOTE, isupKey: 'Ab1!Ab1!' }).ok);
  assert.ok(validateNvrInput({ ...HIK_REMOTE, isupKey: 'x'.repeat(32) }).ok);
});

test('an ISUP recorder may be saved without its own key (the gateway\'s shared key then applies)', () => {
  const result = validateNvrInput({ ...HIK_REMOTE, isupKey: '' });
  assert.ok(result.ok);
  assert.equal(result.value.isupKey, '');
});

test('every other recorder still needs a user name and password, and keeps no ISUP key', () => {
  const cases = [
    { vendor: 'hikvision', host: '192.168.1.64' },
    { vendor: 'cpplus', registrationId: 'NVR001' },
    { vendor: 'auto', registrationId: 'NVR001' },
  ];
  for (const input of cases) {
    const missing = validateNvrInput(input);
    assert.equal(missing.ok, false, JSON.stringify(input));
    assert.match(missing.errors.join('\n'), /username:/);
    assert.match(missing.errors.join('\n'), /password:/);
    const full = validateNvrInput({ ...input, username: 'admin', password: 'pw', isupKey: 'Office-Key-2026' });
    assert.ok(full.ok, JSON.stringify(input));
    assert.equal(full.value.isupKey, '', 'a key only belongs to an ISUP recorder');
  }
});

test('the ISUP key never leaves the server; the page only learns whether one is saved', () => {
  const pub = toPublic({ id: 'a1b2c3d4', ...HIK_REMOTE, username: '', password: '' });
  assert.equal(pub.isupKey, undefined);
  assert.equal(pub.password, undefined);
  assert.equal(pub.hasIsupKey, true);
  assert.equal(toPublic({ id: 'a1b2c3d4', host: 'x', password: 'p' }).hasIsupKey, false);
});

test('the gateway client hands over the keys as tab-separated lines with the token', async () => {
  // Arrange
  const calls = [];
  const request = async (opts) => { calls.push(opts); return { status: 200, body: Buffer.from('{"devices":2}') }; };
  const gw = createIsupGateway({ url: 'http://isup-gateway:8081', token: 'tok_0123456789abcdef', request });

  // Act
  await gw.setKeys([{ deviceId: 'J1', key: 'Key-One-111' }, { deviceId: 'J2', key: 'Key-Two-222' }]);

  // Assert
  assert.equal(calls[0].method, 'PUT');
  assert.equal(calls[0].url, 'http://isup-gateway:8081/devices/keys');
  assert.equal(calls[0].headers.Authorization, 'Bearer tok_0123456789abcdef');
  assert.equal(String(calls[0].body), 'J1\tKey-One-111\nJ2\tKey-Two-222\n');
});

test('the gateway client reports a refused key list', async () => {
  const request = async () => ({ status: 400, body: Buffer.from('{"error":"line 1"}') });
  const gw = createIsupGateway({ url: 'http://gw:8081', token: 'tok_0123456789abcdef', request });
  await assert.rejects(gw.setKeys([{ deviceId: 'J1', key: 'Key-One-111' }]));
});

/** A recorder list and a fake gateway for the key sync. */
function syncHarness(recorders) {
  const sent = [];
  const logs = [];
  let fail = false;
  const isup = {
    enabled: true,
    setKeys: async (keys) => { if (fail) throw new Error('gateway down'); sent.push(keys); },
  };
  const logger = { info: (m) => logs.push(['info', m]), warn: (m) => logs.push(['warn', m]) };
  const sync = createIsupKeySync({ isup, listRecorders: () => recorders.list, logger, intervalMs: 60_000 });
  return { sync, sent, logs, setFail: (v) => { fail = v; } };
}

test('key sync sends only Hikvision recorders at other sites that have their own key', async () => {
  // Arrange
  const recorders = { list: [
    { id: '1', ...HIK_REMOTE },
    { id: '2', vendor: 'hikvision', registrationId: 'NOKEY', isupKey: '' },
    { id: '3', vendor: 'hikvision', host: '192.168.1.64', registrationId: '', isupKey: '' },
    { id: '4', vendor: 'cpplus', registrationId: 'NVR001', isupKey: '' },
  ] };
  const { sync, sent } = syncHarness(recorders);

  // Act
  await sync.now();

  // Assert
  assert.deepEqual(sent, [[{ deviceId: 'J13218363', key: 'Office-Key-2026' }]]);
});

test('key sync logs a failure once, keeps retrying, and logs the recovery', async () => {
  const recorders = { list: [{ id: '1', ...HIK_REMOTE }] };
  const { sync, sent, logs, setFail } = syncHarness(recorders);
  setFail(true);
  await sync.now();
  await sync.now();
  assert.equal(logs.filter(([level]) => level === 'warn').length, 1, 'the same failure is not repeated');
  setFail(false);
  await sync.now();
  assert.equal(sent.length, 1);
  assert.equal(logs.filter(([level]) => level === 'info').length, 1);
  assert.doesNotMatch(logs.map(([, m]) => m).join('\n'), /Office-Key-2026/, 'keys are never logged');
});

test('key sync does nothing when the gateway is not set up', async () => {
  const sync = createIsupKeySync({ isup: { enabled: false }, listRecorders: () => [{ id: '1', ...HIK_REMOTE }] });
  assert.equal(await sync.now(), false);
});

test('notifyOnChange calls back after every add, update and remove', async () => {
  // Arrange
  const store = await createStore(path.join(await mkdtemp(path.join(tmpdir(), 'nvr-keys-')), 'nvrs.json'));
  let changes = 0;
  const watched = notifyOnChange(store, () => { changes += 1; });

  // Act
  const saved = await watched.add(validateNvrInput(HIK_REMOTE).value);
  await watched.update(saved.id, validateNvrInput({ ...HIK_REMOTE, name: 'Office' }).value);
  await watched.remove(saved.id);

  // Assert
  assert.equal(changes, 3);
  assert.equal(watched.list().length, 0);
});

let server;
let base;
let storeFile;
before(async () => {
  storeFile = path.join(await mkdtemp(path.join(tmpdir(), 'nvr-keys-app-')), 'nvrs.json');
  const media = { status: () => ({ running: false, reason: '', url: '/media' }), target: () => null, registerStream: async () => true };
  const logger = { info() {}, warn() {}, error() {} };
  server = createApp({ store: await createStore(storeFile), service: createNvrService({ timeoutMs: 2000 }), media, publicDir: CONFIG.publicDir, logger });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((r) => server.close(r)); });

const call = async (method, url, body) => {
  const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};

test('saving an ISUP recorder stores its key, never returns it, and an empty key on edit keeps it', async () => {
  // Arrange / Act
  const added = await call('POST', '/api/nvrs', { ...HIK_REMOTE, name: 'Office' });
  const { id } = added.body.data;
  const edited = await call('PUT', `/api/nvrs/${id}`, { ...HIK_REMOTE, name: 'Office 2', isupKey: '' });

  // Assert
  assert.equal(added.status, 201);
  assert.equal(added.body.data.isupKey, undefined);
  assert.equal(added.body.data.hasIsupKey, true);
  assert.equal(edited.status, 200);
  const saved = JSON.parse(await readFile(storeFile, 'utf8')).nvrs.find((n) => n.id === id);
  assert.equal(saved.isupKey, 'Office-Key-2026', 'empty key on edit keeps the stored one');
  assert.equal(saved.username, '');
  assert.equal(saved.password, '');
  await fetch(`${base}/api/nvrs/${id}`, { method: 'DELETE' });
});

test('an ISUP Recorder ID is one the gateway accepts: letters, digits, dashes, underscores', () => {
  // Arrange: a dot is fine for a CP Plus Registration ID but the gateway refuses it.
  const dotted = { ...HIK_REMOTE, registrationId: 'site.one' };

  // Act
  const isup = validateNvrInput(dotted);
  const cpplus = validateNvrInput({ vendor: 'cpplus', registrationId: 'site.one', username: 'admin', password: 'secret' });

  // Assert
  assert.equal(isup.ok, false);
  assert.match(isup.errors.join('\n'), /registrationId:/);
  assert.ok(cpplus.ok, JSON.stringify(cpplus.errors));
});

test('a changed Recorder ID does not take the old ID\'s ISUP key along', async () => {
  // Arrange
  const added = await call('POST', '/api/nvrs', { ...HIK_REMOTE, registrationId: 'SITE_A', name: 'Site A' });
  const { id } = added.body.data;

  // Act
  const edited = await call('PUT', `/api/nvrs/${id}`, { ...HIK_REMOTE, registrationId: 'SITE_B', name: 'Site A', isupKey: '' });

  // Assert
  assert.equal(edited.status, 200);
  assert.equal(edited.body.data.hasIsupKey, false);
  await fetch(`${base}/api/nvrs/${id}`, { method: 'DELETE' });
});

test('two recorders at other sites cannot share a Recorder ID', async () => {
  // Arrange
  const first = await call('POST', '/api/nvrs', { ...HIK_REMOTE, registrationId: 'SITE_C', name: 'One' });
  const other = await call('POST', '/api/nvrs', { ...HIK_REMOTE, registrationId: 'SITE_D', name: 'Two' });

  // Act
  const duplicate = await call('POST', '/api/nvrs', { vendor: 'cpplus', registrationId: 'SITE_C', username: 'admin', password: 'secret' });
  const renamed = await call('PUT', `/api/nvrs/${other.body.data.id}`, { ...HIK_REMOTE, registrationId: 'SITE_C', name: 'Two' });
  const unchanged = await call('PUT', `/api/nvrs/${first.body.data.id}`, { ...HIK_REMOTE, registrationId: 'SITE_C', name: 'One again' });

  // Assert
  assert.equal(duplicate.status, 400);
  assert.deepEqual(duplicate.body.details, ['registrationId: already used by another recorder']);
  assert.equal(renamed.status, 400);
  assert.equal(unchanged.status, 200, 'a recorder keeps its own ID');
  for (const r of [first, other]) await fetch(`${base}/api/nvrs/${r.body.data.id}`, { method: 'DELETE' });
});
