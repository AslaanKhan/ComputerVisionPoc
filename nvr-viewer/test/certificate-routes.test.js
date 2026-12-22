import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { createStore } from '../src/store.js';
import { CONFIG } from '../src/config.js';
import { isAutoConnectRecorder, normaliseFingerprint } from '../src/web/certificate-routes.js';

const FP_A = 'a1'.repeat(32);
const FP_B = 'b2'.repeat(32);
const media = { status: () => ({ running: true, reason: '', url: '/media' }), target: () => null, registerStream: async () => true };
const logger = { info: () => {}, warn: () => {}, error: () => {} };
const dropped = [];
const service = {
  forget: () => {}, sessions: { dropSession: (nvr) => { dropped.push(nvr.id); return 'auto-connect'; }, status: () => null },
};
let server; let base; let store;

before(async () => {
  store = await createStore(path.join(await mkdtemp(path.join(tmpdir(), 'nvr-cert-')), 'nvrs.json'));
  server = createApp({ store, service, media, publicDir: CONFIG.publicDir, logger });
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
const remote = { name: 'Branch', registrationId: 'BRANCH1', vendor: 'cpplus', username: 'admin', password: 'pw' };

test('helpers: fingerprints are normalised; only Auto Connect recorders have a certificate', () => {
  assert.equal(normaliseFingerprint(FP_A.toUpperCase().match(/../g).join(':')), FP_A);
  assert.equal(normaliseFingerprint('abc'), '');
  assert.equal(normaliseFingerprint(undefined), '');
  assert.equal(isAutoConnectRecorder({ registrationId: 'X', vendor: 'cpplus', host: '' }), true);
  assert.equal(isAutoConnectRecorder({ registrationId: 'X', vendor: 'auto', host: '' }), true);
  assert.equal(isAutoConnectRecorder({ registrationId: 'X', vendor: 'hikvision', host: '' }), false, 'ISUP has keys, not certificates');
  assert.equal(isAutoConnectRecorder({ registrationId: 'X', vendor: 'cpplus', host: '10.0.0.5' }), false);
});

test('the page sees the waiting certificates and can approve only one of them', async () => {
  // Arrange: a recorder dialled in twice with two different certificates
  const { id } = (await api('POST', '/api/nvrs', remote)).body.data;
  await store.noteWaitingCertificate(id, { fingerprint: FP_A, ip: '198.51.100.7', at: 1000 });
  await store.noteWaitingCertificate(id, { fingerprint: FP_B, ip: '203.0.113.9', at: 2000 });

  // Act / Assert: what the page shows
  const view = (await api('GET', `/api/nvrs/${id}/certificate`)).body.data;
  assert.equal(view.autoConnect, true);
  assert.equal(view.approved, '');
  assert.deepEqual(view.waiting.map((w) => [w.fingerprint, w.ip]), [[FP_A, '198.51.100.7'], [FP_B, '203.0.113.9']]);

  // A fingerprint that never dialled in cannot be approved here
  const made = await api('POST', `/api/nvrs/${id}/certificate`, { fingerprint: 'cc'.repeat(32) });
  assert.equal(made.status, 400);
  assert.equal((await api('POST', `/api/nvrs/${id}/certificate`, { fingerprint: 'nope' })).status, 400);

  const approved = await api('POST', `/api/nvrs/${id}/certificate`, { fingerprint: FP_A.toUpperCase().match(/../g).join(':') });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.data.approved, FP_A);
  assert.deepEqual(approved.body.data.waiting, []);
  assert.equal(store.get(id).tlsPin, FP_A);

  const again = await api('POST', `/api/nvrs/${id}/certificate`, { fingerprint: FP_B });
  assert.equal(again.status, 409, 'a second certificate needs the first forgotten');
  assert.equal(store.get(id).tlsPin, FP_A);
  await api('DELETE', `/api/nvrs/${id}`);
});

test('forgetting the approved certificate ends the session and the next dial waits again', async () => {
  const { id } = (await api('POST', '/api/nvrs', remote)).body.data;
  await store.pinTls(id, FP_A);
  const forgotten = await api('DELETE', `/api/nvrs/${id}/certificate`);
  assert.equal(forgotten.status, 200);
  assert.equal(forgotten.body.data.approved, '');
  assert.equal(store.get(id).tlsPin, '');
  assert.ok(dropped.includes(id), 'the signed-in session was closed');
  await api('DELETE', `/api/nvrs/${id}`);
});

test('recorders without Auto Connect, unknown ids and cross-site requests are refused', async () => {
  const local = (await api('POST', '/api/nvrs', {
    name: 'Local', host: '10.20.30.40', vendor: 'hikvision', username: 'admin', password: 'pw',
  })).body.data;
  assert.equal((await api('POST', `/api/nvrs/${local.id}/certificate`, { fingerprint: FP_A })).status, 409);
  assert.equal((await api('DELETE', `/api/nvrs/${local.id}/certificate`)).status, 409);
  assert.equal((await api('GET', '/api/nvrs/ffffffff/certificate')).status, 404);
  assert.equal((await api('POST', '/api/nvrs/ffffffff/certificate', { fingerprint: FP_A })).status, 404);

  const res = await fetch(`${base}/api/nvrs/${local.id}/certificate`, {
    method: 'DELETE', headers: { Origin: 'https://evil.example' },
  });
  assert.equal(res.status, 403, 'the CSRF guard covers these routes');
  await api('DELETE', `/api/nvrs/${local.id}`);
});
