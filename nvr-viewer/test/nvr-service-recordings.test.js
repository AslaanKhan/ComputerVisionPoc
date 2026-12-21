import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNvrService } from '../src/nvr-service.js';
import { parseClock } from '../src/recordings/clock.js';

const REMOTE = Object.freeze({
  id: '1a2b3c4d', updatedAt: 't1', host: '', httpPort: 80, rtspPort: 554, username: '', password: '',
  vendor: 'hikvision', registrationId: 'J13218363',
});
const LOCAL = Object.freeze({
  id: '2b3c4d5e', updatedAt: 't1', host: '192.168.1.64', httpPort: 80, rtspPort: 554, username: 'admin', password: 'p@ss',
  vendor: 'hikvision', registrationId: '',
});
const CPPLUS = Object.freeze({ ...REMOTE, id: '3c4d5e6f', vendor: 'cpplus', registrationId: 'CP1' });
const START = parseClock('2026-12-21T10:15:00');
const SPAN = { cameraNo: 5, start: START, end: START + 3600 };
const EMPTY_PAGE = '<CMSearchResult><responseStatus>true</responseStatus><responseStatusStrg>NO MATCHES</responseStatusStrg></CMSearchResult>';

const noDirect = () => { throw new Error('must not dial a remote recorder directly'); };
const noCpplus = { registeredSession: () => null, acquire: noDirect, openOnce: noDirect, release() {}, dropSession: () => 'session' };

const fakeGateway = ({ playback = true } = {}) => {
  const posted = [];
  return {
    posted,
    enabled: true,
    isConnected: async () => true,
    playbackReady: async () => playback,
    playbackSource: (id, ch, start, end) => `ffmpeg:gw/playback/${id}/${ch}?start=${start}&end=${end}`,
    clientFor: () => ({ postXml: async (path, xml) => { posted.push({ path, xml }); return { body: Buffer.from(EMPTY_PAGE) }; } }),
  };
};

test('an ISUP recorder can search; playback follows what the gateway can do', async () => {
  const withPlayback = createNvrService({ clientFactory: noDirect, cpplus: noCpplus, isup: fakeGateway() });
  assert.deepEqual(await withPlayback.recordingSupport(REMOTE), { search: true, playback: true });
  assert.equal(await withPlayback.playbackSource(REMOTE, SPAN), 'ffmpeg:gw/playback/J13218363/5?start=20261221T101500&end=20261221T111500');
  const oldGateway = createNvrService({ clientFactory: noDirect, cpplus: noCpplus, isup: fakeGateway({ playback: false }) });
  assert.deepEqual(await oldGateway.recordingSupport(REMOTE), { search: true, playback: false });
  assert.equal(await oldGateway.playbackSource(REMOTE, SPAN), null);
});

test('the search goes through the gateway tunnel as an ISAPI POST', async () => {
  const gateway = fakeGateway();
  const service = createNvrService({ clientFactory: noDirect, cpplus: noCpplus, isup: gateway });
  const found = await service.searchRecordings(REMOTE, { cameraNos: [5], from: START, to: START + 3600 });
  assert.deepEqual(found, [{ cameraNo: 5, segments: [], truncated: false }]);
  assert.equal(gateway.posted[0].path, '/ISAPI/ContentMgmt/search');
  assert.match(gateway.posted[0].xml, /<trackID>501<\/trackID>/);
});

test('a CP Plus recorder has no recordings here yet', async () => {
  const service = createNvrService({ clientFactory: noDirect, cpplus: noCpplus, isup: fakeGateway() });
  assert.deepEqual(await service.recordingSupport(CPPLUS), { search: false, playback: false });
  assert.equal(await service.playbackSource(CPPLUS, SPAN), null);
  await assert.rejects(service.searchRecordings(CPPLUS, { cameraNos: [1], from: START, to: START + 60 }), /aren't available/);
});

test('a directly reached Hikvision recorder plays back over RTSP with its login', async () => {
  const service = createNvrService({ clientFactory: () => ({}), cpplus: noCpplus, isup: fakeGateway() });
  assert.deepEqual(await service.recordingSupport(LOCAL), { search: true, playback: true });
  assert.equal(await service.playbackSource(LOCAL, SPAN),
    'rtsp://admin:p%40ss@192.168.1.64:554/Streaming/tracks/501/?starttime=20261221T101500Z&endtime=20261221T111500Z');
});
