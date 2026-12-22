// Evidence packs through the app: export a recording (fake ISUP gateway and ffmpeg), make a pack
// from it, download the zip, delete it. Also the boundary checks. Nothing reaches a recorder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { createNvrService } from '../src/nvr-service.js';
import { createIsupGateway } from '../src/isup/gateway.js';
import { createMp4Jobs } from '../src/clips/mp4-jobs.js';
import { createExportNotes } from '../src/clips/export-notes.js';
import { createEvidencePacks } from '../src/evidence/packs.js';
import { validatePackRequest } from '../src/web/evidence-routes.js';
import { CONFIG } from '../src/config.js';
import { fakeFfmpeg, manualTimers } from './helpers/fake-ffmpeg.js';
import { readZip } from './helpers/zip-reader.js';

const HIK = Object.freeze({ id: '1a2b3c4d', name: 'Shop', updatedAt: 't1', host: '', vendor: 'hikvision', registrationId: 'J13218363' });
const HIK_DIRECT = Object.freeze({
  id: '2b3c4d5e', name: 'Depot', updatedAt: 't1', vendor: 'hikvision', host: '192.0.2.20', rtspPort: 554, username: 'admin', password: 's3cret',
});
const GATEWAY = 'http://gateway.test:8080';
const silent = { info() {}, warn() {}, error() {} };
const servers = [];
after(() => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))));

async function startApp({ withPacks = true } = {}) {
  const store = { get: (id) => [HIK, HIK_DIRECT].find((n) => n.id === id) ?? null, list: () => [HIK, HIK_DIRECT] };
  const isup = createIsupGateway({
    url: GATEWAY, token: 'gw-token', request: async () => ({ status: 200, body: Buffer.from(JSON.stringify({ playback: true })) }),
  });
  const noSession = async () => { throw new Error('no CP Plus session may be opened here'); };
  const service = createNvrService({ isup, cpplus: { acquire: noSession, openOnce: noSession, registeredSession: () => null, release() {}, dropSession: () => 'x' } });
  const media = {
    status: () => ({ running: true, reason: '', url: '/media' }), target: () => null, hasStream: async () => true,
    registerStream: async () => true, removeStream: async () => true,
  };
  const root = await mkdtemp(path.join(tmpdir(), 'nvr-evidence-routes-'));
  const ffmpeg = fakeFfmpeg();
  const timers = manualTimers();
  const clips = createMp4Jobs({
    dir: path.join(root, 'clips'), ffmpegBin: 'ffmpeg', spawnFn: ffmpeg.spawnFn, logger: silent,
    setTimer: timers.setTimer, clearTimer: timers.clearTimer, statfsFn: async () => ({ bavail: 1e9, bsize: 4096 }),
  });
  const exportNotes = createExportNotes({ dir: path.join(root, 'notes') });
  const evidence = withPacks ? await createEvidencePacks({
    dir: path.join(root, 'evidence'), clips, notes: exportNotes, ffmpegBin: 'ffmpeg', fontFile: null, appVersion: '0.1.0', logger: silent,
    statfsFn: async () => ({ bavail: 1e12, bsize: 1 }),
  }) : null;
  const server = createApp({ store, service, media, publicDir: CONFIG.publicDir, logger: silent, clips, evidence, exportNotes });
  servers.push(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  return { call, evidence };
}

/** Exports 10:00-10:05 of camera 3 and stops it, so it is a saved recording. */
async function savedRecording(call, nvrId = HIK.id) {
  const res = await call('POST', `/api/nvrs/${nvrId}/exports`, { camera: 3, start: '2026-12-21T10:00:00', end: '2026-12-21T10:05:00' });
  assert.equal(res.status, 201);
  const done = await call('POST', `/api/clips/${res.body.data.id}/stop`, {});
  assert.equal(done.body.data.state, 'done');
  return res.body.data.id;
}

test('make a pack from a saved recording, follow it, download it and delete it', async () => {
  const { call, evidence } = await startApp();
  const clipId = await savedRecording(call);
  const made = await call('POST', `/api/clips/${clipId}/evidence`, { exportedBy: 'PC Jane', cameraName: 'Front gate' });
  assert.equal(made.status, 202);
  await evidence.settled();
  const listed = await call('GET', '/api/evidence');
  assert.equal(listed.body.data.available, true);
  assert.equal(listed.body.data.watermark, false, 'no font here, so no watermark is offered');
  const pack = listed.body.data.packs[0];
  assert.equal(pack.state, 'done', pack.error);
  const download = await call('GET', `/api/evidence/${pack.id}/file`);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'application/zip');
  assert.equal(download.headers.get('content-disposition'), 'attachment; filename="evidence-camera3-20261221T100000.zip"');
  const cert = JSON.parse(readZip(download.body).get('certificate.json'));
  assert.equal(cert.recorder.name, 'Shop');
  assert.deepEqual(cert.requested, { start: '2026-12-21T10:00:00', end: '2026-12-21T10:05:00' }, 'from the note made when it was saved');
  assert.equal(cert.exportedBy, 'PC Jane');
  assert.equal((await call('DELETE', `/api/evidence/${pack.id}`)).status, 200);
  assert.equal((await call('GET', `/api/evidence/${pack.id}`)).status, 404);
});

test('the recorder login never reaches the pack, even from a recorder on this network', async () => {
  const { call, evidence } = await startApp();
  const clipId = await savedRecording(call, HIK_DIRECT.id);
  const made = await call('POST', `/api/clips/${clipId}/evidence`, {});
  await evidence.settled();
  const zip = (await call('GET', `/api/evidence/${made.body.data.id}/file`)).body.toString('latin1');
  for (const secret of ['s3cret', 'admin', '192.0.2.20', 'gw-token']) assert.ok(!zip.includes(secret), secret);
});

test('a watermark without a font on the server is refused with plain words', async () => {
  const { call } = await startApp();
  const clipId = await savedRecording(call);
  const res = await call('POST', `/api/clips/${clipId}/evidence`, { watermark: true });
  assert.equal(res.status, 503);
  assert.match(res.body.error, /font/);
});

test('bad requests are refused at the boundary', async () => {
  const { call } = await startApp();
  const clipId = await savedRecording(call);
  const bad = [{ watermark: 'yes' }, { exportedBy: 'x'.repeat(81) }, { exportedBy: '<b>' }, { cameraName: 5 }, { extra: 1 }, []];
  for (const body of bad) assert.equal((await call('POST', `/api/clips/${clipId}/evidence`, body)).status, 400, JSON.stringify(body));
  assert.equal((await call('POST', '/api/clips/rec_1a2b3c4d_3_20261221T100000_000000/evidence', {})).status, 404);
  assert.equal((await call('POST', '/api/clips/live_1a2b3c4d_101_20261221T100000_abcdef/evidence', {})).status, 404, 'live clips have no route');
  assert.equal((await call('GET', '/api/evidence/ev_..%2F..%2Fx/file')).status, 404);
  assert.equal((await call('GET', '/api/evidence/ev_20261222T100000_00000000/file')).status, 404);
});

test('without the pack store the routes say it is not set up', async () => {
  const { call } = await startApp({ withPacks: false });
  assert.equal((await call('GET', '/api/evidence')).body.data.available, false);
  assert.equal((await call('POST', '/api/clips/rec_1a2b3c4d_3_20261221T100000_abcdef/evidence', {})).status, 503);
});

test('validatePackRequest keeps only what it knows, trimmed', () => {
  assert.deepEqual(validatePackRequest({ watermark: true, exportedBy: '  Jane  ' }).value, { watermark: true, exportedBy: 'Jane', cameraName: '' });
  assert.deepEqual(validatePackRequest({}).value, { watermark: false, exportedBy: '', cameraName: '' });
  assert.match(validatePackRequest(null).error, /details/);
});

test('deleting a saved recording forgets its note', async () => {
  const { call } = await startApp();
  const clipId = await savedRecording(call);
  assert.equal((await call('DELETE', `/api/clips/${clipId}`)).status, 200);
  assert.equal((await call('POST', `/api/clips/${clipId}/evidence`, {})).status, 404);
});
