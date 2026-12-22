import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { createStore } from '../src/store.js';
import { createNvrService } from '../src/nvr-service.js';
import { validateNvrInput } from '../src/validation.js';
import { CONFIG } from '../src/config.js';
import { closedPort, startMockNvr } from './helpers/mock-nvr.js';

const PASSWORD = 'S3cret!pass';
const lines = [];
const logger = { info: (m) => lines.push(['INFO', m]), warn: (m) => lines.push(['WARN', m]), error: (m) => lines.push(['ERROR', m]) };
const media = { status: () => ({ running: true, reason: '', url: '/media' }), target: () => null, registerStream: async () => true };
let nvr; let server; let base; let storeFile;

before(async () => {
  nvr = await startMockNvr({ password: PASSWORD });
  storeFile = path.join(await mkdtemp(path.join(tmpdir(), 'nvr-edit-')), 'nvrs.json');
  server = createApp({ store: await createStore(storeFile), service: createNvrService({ timeoutMs: 2000 }), media, publicDir: CONFIG.publicDir, logger });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await nvr.close();
});

const api = async (method, url, body, headers = { 'Content-Type': 'application/json' }) => {
  const res = await fetch(base + url, { method, headers: body ? headers : {}, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const input = (overrides = {}) => ({ name: 'Shop front', host: '127.0.0.1', httpPort: nvr.port, vendor: 'hikvision', username: 'admin', password: PASSWORD, ...overrides });

test('an empty registrationId is accepted and means "not set"', () => {
  const result = validateNvrInput({ host: '10.0.0.5', username: 'a', password: 'b', registrationId: '' });
  assert.ok(result.ok, JSON.stringify(result.errors));
  assert.equal(result.value.registrationId, '');
  assert.ok(validateNvrInput({ host: '10.0.0.5', username: 'a', password: 'b', registrationId: '  ', name: '' }).ok);
  assert.equal(validateNvrInput({ username: 'a', password: 'b', registrationId: '' }).ok, false, 'still needs an address or an ID');
  assert.equal(validateNvrInput({ host: '10.0.0.5', username: 'a', password: 'b', registrationId: 'a"b' }).ok, false);
});

test('PUT /api/nvrs/:id edits a recorder, keeps the password when left empty, and reconnects with new settings', async () => {
  const deadPort = await closedPort();
  const { id, createdAt } = (await api('POST', '/api/nvrs', input({ httpPort: deadPort }))).body.data;
  assert.equal((await api('GET', `/api/nvrs/${id}/health`)).body.data.status, 'offline');

  const moved = await api('PUT', `/api/nvrs/${id}`, input({ name: 'Shop front (new)', password: '' }));
  assert.equal(moved.status, 400, 'a new port with an empty password must not reuse the saved one');
  assert.ok(moved.body.details.some((d) => d.startsWith('password: type the password again')), JSON.stringify(moved.body));

  const edited = await api('PUT', `/api/nvrs/${id}`, input({ name: 'Shop front (new)' }));
  assert.equal(edited.status, 200);
  assert.equal(edited.body.data.id, id);
  assert.equal(edited.body.data.name, 'Shop front (new)');
  assert.equal(edited.body.data.httpPort, nvr.port);
  assert.equal(edited.body.data.createdAt, createdAt);
  assert.equal(edited.body.data.password, undefined, 'never returns the password');

  const renamed = await api('PUT', `/api/nvrs/${id}`, input({ name: 'Shop front (renamed)', password: '' }));
  assert.equal(renamed.status, 200, 'same address: an empty password keeps the saved one');
  const saved = JSON.parse(await readFile(storeFile, 'utf8')).nvrs.find((n) => n.id === id);
  assert.equal(saved.password, PASSWORD, 'empty password keeps the stored one');

  const health = await api('GET', `/api/nvrs/${id}/health`);
  assert.equal(health.body.data.status, 'online', 'the cached connection to the old port was dropped');

  const missingPassword = input();
  delete missingPassword.password;
  assert.equal((await api('PUT', `/api/nvrs/${id}`, missingPassword)).status, 200);

  const changed = await api('PUT', `/api/nvrs/${id}`, input({ password: 'wrong' }));
  assert.equal(changed.status, 200);
  assert.equal((await api('GET', `/api/nvrs/${id}/health`)).body.data.status, 'auth', 'a typed password replaces the old one');
  await api('DELETE', `/api/nvrs/${id}`);
});

test('PUT /api/nvrs/:id: 404 for unknown ids, 400 for bad input, guarded like other writes', async () => {
  assert.equal((await api('PUT', '/api/nvrs/ffffffff', input())).status, 404);
  const { id } = (await api('POST', '/api/nvrs', input())).body.data;
  const bad = await api('PUT', `/api/nvrs/${id}`, input({ host: 'http://x/y' }));
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'VALIDATION');
  assert.equal((await api('PUT', `/api/nvrs/${id}`, input(), { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await api('PUT', `/api/nvrs/${id}`, input(), { 'Content-Type': 'application/json', Origin: 'https://evil.example' })).status, 403);
  await api('DELETE', `/api/nvrs/${id}`);
});

test('health polling logs a recorder going down and coming back once each', async () => {
  const deadPort = await closedPort();
  const { id } = (await api('POST', '/api/nvrs', input({ name: 'Gate', httpPort: deadPort }))).body.data;
  lines.length = 0;
  await api('GET', `/api/nvrs/${id}/health`);
  await api('GET', `/api/nvrs/${id}/health`);
  await api('PUT', `/api/nvrs/${id}`, input({ name: 'Gate' }));
  await api('GET', `/api/nvrs/${id}/health`);
  const reach = lines.filter(([, m]) => m.startsWith('Recorder "Gate"'));
  assert.deepEqual(reach, [['WARN', 'Recorder "Gate" is not answering.']], 'one line for many polls; an edit starts fresh');
  await api('DELETE', `/api/nvrs/${id}`);
});

test('diagnostics adds camera totals only after a camera list was fetched', async () => {
  const before = await api('GET', '/api/diagnostics');
  assert.equal(before.body.data.cameras, undefined);
  const { id } = (await api('POST', '/api/nvrs', input())).body.data;
  await api('GET', `/api/nvrs/${id}/cameras`);
  const afterList = await api('GET', '/api/diagnostics');
  assert.deepEqual(afterList.body.data.cameras, { total: 3, online: 2 });
  await api('DELETE', `/api/nvrs/${id}`);
  assert.equal((await api('GET', '/api/diagnostics')).body.data.cameras, undefined, 'removed recorders are not counted');
});

test('deviceKind is optional, only recorder or camera, and absent when not sent', () => {
  const base = { host: '10.0.0.5', username: 'a', password: 'b' };
  assert.equal(validateNvrInput(base).value.deviceKind, undefined);
  assert.equal(validateNvrInput({ ...base, deviceKind: 'camera' }).value.deviceKind, 'camera');
  assert.equal(validateNvrInput({ ...base, deviceKind: 'toaster' }).ok, false);
});

test('a camera added on its own stays marked as a camera after an edit that does not send the kind', async () => {
  const added = await api('POST', '/api/nvrs', input({ name: 'Front Door', deviceKind: 'camera' }));
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.equal(added.body.data.deviceKind, 'camera');

  const edited = await api('PUT', `/api/nvrs/${added.body.data.id}`, input({ name: 'Front Door 2', password: '' }));
  assert.equal(edited.status, 200);
  assert.equal(edited.body.data.deviceKind, 'camera', 'kept from the saved entry');
  const listed = (await api('GET', '/api/nvrs')).body.data.find((n) => n.id === added.body.data.id);
  assert.equal(listed.deviceKind, 'camera');
});
