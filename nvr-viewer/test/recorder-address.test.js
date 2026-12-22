import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  allowLoopbackRecorders, connectionTarget, forbiddenRecorderHost, LOOPBACK_TEXT,
} from '../src/recorder-address.js';
import { createApp } from '../src/app.js';
import { createStore } from '../src/store.js';
import { createNvrService } from '../src/nvr-service.js';
import { CONFIG } from '../src/config.js';

test('loopback, link-local, metadata and "this host" addresses are refused', () => {
  const refused = [
    '127.0.0.1', '127.8.9.10', 'localhost', 'LOCALHOST.', 'cams.localhost', '::1', '[::1]', '0:0:0:0:0:0:0:1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '169.254.169.254', '169.254.1.1', '::ffff:169.254.169.254',
    'fe80::1', 'fe80::1%eth0', '0.0.0.0', '::', 'metadata.google.internal', 'instance-data',
  ];
  for (const host of refused) assert.notEqual(forbiddenRecorderHost(host), '', host);
});

test('IPv4 in odd spellings is refused, so "127.1" or "2130706433" cannot slip past', () => {
  for (const host of ['2130706433', '127.1', '0x7f.0.0.1', '0177.0.0.1', '0x7f000001']) {
    assert.match(forbiddenRecorderHost(host), /four numbers/, host);
  }
});

test("the platform's own container names are refused", () => {
  for (const host of ['nvr-viewer', 'isup-gateway', 'caddy', 'nvr-caddy']) {
    assert.match(forbiddenRecorderHost(host), /own services/, host);
  }
});

test('LAN, public and DNS addresses stay allowed, and an empty address is fine', () => {
  const allowed = [
    '', '192.168.1.64', '10.0.0.5', '172.16.0.1', '172.31.255.254', '100.64.0.1', '8.8.8.8',
    'fd00::1', '2001:db8::5', 'nvr.example.com', 'nvr-1', 'shop-dvr', '1e100.net',
  ];
  for (const host of allowed) assert.equal(forbiddenRecorderHost(host), '', host);
});

test('loopback is allowed only when asked for (a server that listens on this computer alone)', () => {
  assert.equal(forbiddenRecorderHost('127.0.0.1', { allowLoopback: true }), '');
  assert.equal(forbiddenRecorderHost('::1', { allowLoopback: true }), '');
  assert.equal(forbiddenRecorderHost('127.0.0.1'), LOOPBACK_TEXT);
  assert.notEqual(forbiddenRecorderHost('169.254.169.254', { allowLoopback: true }), '', 'metadata is never allowed');

  assert.equal(allowLoopbackRecorders({}, '127.0.0.1'), true);
  assert.equal(allowLoopbackRecorders({}, 'localhost'), true);
  assert.equal(allowLoopbackRecorders({}, '::1'), true);
  assert.equal(allowLoopbackRecorders({}, '0.0.0.0'), false, 'the container listens on every interface');
  assert.equal(allowLoopbackRecorders({ NVR_APP_ALLOW_LOCAL_RECORDERS: '0' }, '127.0.0.1'), false);
  assert.equal(allowLoopbackRecorders({ NVR_APP_ALLOW_LOCAL_RECORDERS: '1' }, '0.0.0.0'), true);
});

test('connectionTarget changes with the address, any port, or (at another site) the Recorder ID', () => {
  const local = { host: '192.168.1.64', httpPort: 80, rtspPort: 554, sdkPort: 25001, registrationId: '' };
  assert.equal(connectionTarget(local), connectionTarget({ ...local, host: '192.168.1.64 ' }));
  assert.equal(connectionTarget(local), connectionTarget({ ...local, name: 'renamed', vendor: 'hikvision' }));
  assert.notEqual(connectionTarget(local), connectionTarget({ ...local, host: '192.168.1.65' }));
  assert.notEqual(connectionTarget(local), connectionTarget({ ...local, httpPort: 8080 }));
  assert.notEqual(connectionTarget(local), connectionTarget({ ...local, rtspPort: 10554 }));
  assert.notEqual(connectionTarget(local), connectionTarget({ ...local, sdkPort: 37777 }));
  const remote = { host: '', registrationId: 'SHOP1', httpPort: 80 };
  assert.equal(connectionTarget(remote), connectionTarget({ ...remote, httpPort: 8080 }), 'ports do not matter for a dial-in');
  assert.notEqual(connectionTarget(remote), connectionTarget({ ...remote, registrationId: 'SHOP2' }));
});

// --- The API: add, test and edit go through the same checks. ---

const media = { status: () => ({ running: true, reason: '', url: '/media' }), target: () => null, registerStream: async () => true };
const logger = { info: () => {}, warn: () => {}, error: () => {} };
let server; let base; let storeFile;

before(async () => {
  storeFile = path.join(await mkdtemp(path.join(tmpdir(), 'nvr-addr-')), 'nvrs.json');
  // As in the container: the server is reachable from the network, so loopback is refused.
  const app = createApp({
    store: await createStore(storeFile), service: createNvrService({ timeoutMs: 500 }), media,
    publicDir: CONFIG.publicDir, logger, allowLocalRecorders: false,
  });
  server = app;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((r) => server.close(r)); });

const api = async (method, url, body) => {
  const res = await fetch(base + url, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};
const recorder = (extra = {}) => ({ name: 'Shop', host: '10.20.30.40', vendor: 'hikvision', username: 'admin', password: 'pw-1', ...extra });

test('adding or testing a recorder at a metadata or loopback address is refused before any connection', async () => {
  for (const host of ['169.254.169.254', '127.0.0.1', 'localhost', 'isup-gateway']) {
    const added = await api('POST', '/api/nvrs', recorder({ host }));
    assert.equal(added.status, 400, host);
    assert.ok(added.body.details.some((d) => d.startsWith('host: ')), JSON.stringify(added.body));
    const tested = await api('POST', '/api/nvrs/test', recorder({ host }));
    assert.equal(tested.status, 400, host);
  }
  assert.equal((await api('GET', '/api/nvrs')).body.data.length, 0, 'nothing was saved');
});

test('an edit that moves a recorder must carry its password; a rename at the same address keeps it', async () => {
  const { id } = (await api('POST', '/api/nvrs', recorder())).body.data;

  const moved = await api('PUT', `/api/nvrs/${id}`, recorder({ host: '203.0.113.9', password: '' }));
  assert.equal(moved.status, 400);
  assert.deepEqual(moved.body.details.map((d) => d.split(':')[0]), ['password']);

  const newPort = await api('PUT', `/api/nvrs/${id}`, recorder({ httpPort: 8080, password: '' }));
  assert.equal(newPort.status, 400, 'a port change counts as a move (port forwarding reaches another device)');

  const toLoopback = await api('PUT', `/api/nvrs/${id}`, recorder({ host: '127.0.0.1' }));
  assert.equal(toLoopback.status, 400);

  const renamed = await api('PUT', `/api/nvrs/${id}`, recorder({ name: 'Shop (front)', password: '' }));
  assert.equal(renamed.status, 200);
  const movedWithPassword = await api('PUT', `/api/nvrs/${id}`, recorder({ host: '203.0.113.9', password: 'pw-2' }));
  assert.equal(movedWithPassword.status, 200);

  const saved = JSON.parse(await readFile(storeFile, 'utf8')).nvrs.find((n) => n.id === id);
  assert.equal(saved.host, '203.0.113.9');
  assert.equal(saved.password, 'pw-2');
  await api('DELETE', `/api/nvrs/${id}`);
});

test('a CP Plus recorder at another site keeps its password unless its Registration ID changes', async () => {
  const remote = { name: 'Branch', host: '', registrationId: 'BRANCH1', vendor: 'cpplus', username: 'admin', password: 'pw-1' };
  const { id } = (await api('POST', '/api/nvrs', remote)).body.data;
  assert.equal((await api('PUT', `/api/nvrs/${id}`, { ...remote, name: 'Branch 1', password: '' })).status, 200);
  const newId = await api('PUT', `/api/nvrs/${id}`, { ...remote, registrationId: 'BRANCH2', password: '' });
  assert.equal(newId.status, 400);
  assert.ok(newId.body.details[0].startsWith('password: '));
  await api('DELETE', `/api/nvrs/${id}`);
});
