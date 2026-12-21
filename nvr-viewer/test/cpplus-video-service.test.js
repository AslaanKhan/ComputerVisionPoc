// How nvr-service uses CP Plus private-protocol video (NVR_APP_CPPLUS_VIDEO): only when it is
// on and ready, and only for CP Plus recorders on this network. Off, nothing changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNvrService } from '../src/nvr-service.js';
import { servesRecorder } from '../src/cpplus/live-video.js';

const LAN = Object.freeze({ id: 'c0ffee01', updatedAt: 't1', vendor: 'cpplus', host: '192.0.2.10', rtspPort: 554, username: 'u', password: 'p' });
const REMOTE = Object.freeze({ ...LAN, id: 'c0ffee02', host: '', registrationId: 'NVR001' });

/** A session manager that fails loudly if anything tries to reach a recorder. */
const noSessions = {
  acquire: async () => { throw new Error('no recorder may be contacted here'); },
  registeredSession: () => null,
  release() {},
};
const noIsup = { enabled: false, playbackReady: async () => false };

function fakeVideo({ ready = true } = {}) {
  const calls = [];
  return {
    calls,
    ready,
    servesRecorder,
    liveSource: (id, streamId) => `ffmpeg:http://127.0.0.1:1/cpplus-live/${id}/${streamId}?token=t#input=cpplus#video=copy`,
    snapshot: async (nvr, streamId, opts) => { calls.push({ nvr, streamId, opts }); return Buffer.from([0xff, 0xd8]); },
  };
}

const service = (cpplusVideo) => createNvrService({ cpplus: noSessions, isup: noIsup, cpplusVideo });

test('flag off: a CP Plus on this network keeps its RTSP address and Auto Connect has none', async () => {
  const off = service(undefined);
  const address = await off.streamAddress(LAN, '102');
  assert.equal(address.url, 'rtsp://u:p@192.0.2.10:554/cam/realmonitor?channel=1&subtype=1');
  assert.equal(address.path, '/cam/realmonitor?channel=1&subtype=1');
  assert.equal(await off.streamAddress(REMOTE, '102'), null);
});

test('flag off: CP Plus still pictures are unavailable as before', async () => {
  const off = createNvrService({ cpplus: { ...noSessions, acquire: async () => ({}) }, isup: noIsup });
  await assert.rejects(off.getSnapshot(LAN, '101'), (err) => err.code === 'NOT_FOUND');
});

test('flag on: a CP Plus on this network plays through the private protocol', async () => {
  const video = fakeVideo();
  const on = service(video);
  const address = await on.streamAddress(LAN, '102');
  assert.equal(address.url, video.liveSource(LAN.id, '102'));
  assert.equal(address.path, 'CP Plus private 102');
  assert.equal(address.audio, false);
  assert.equal(address.audioInSource, true, 'no RTSP sound source is added');
  const signal = new AbortController().signal;
  assert.deepEqual([...(await on.getSnapshot(LAN, '101', { signal }))], [0xff, 0xd8]);
  assert.equal(video.calls[0].opts.signal, signal);
});

test('flag on without the Auto Connect listener: Auto Connect recorders and other brands are unchanged', async () => {
  const on = service(fakeVideo());
  assert.equal(await on.streamAddress(REMOTE, '102'), null);
  const dahua = { ...LAN, vendor: 'dahua' };
  assert.match((await on.streamAddress(dahua, '101')).url, /^rtsp:\/\//);
});

test('flag on but the loopback server did not start: RTSP as before', async () => {
  const video = fakeVideo({ ready: false });
  const address = await service(video).streamAddress(LAN, '101');
  assert.match(address.url, /^rtsp:\/\//);
});

test('flag on with the Auto Connect listener: an Auto Connect CP Plus plays through the private protocol', async () => {
  const video = { ...fakeVideo(), servesRecorder: (nvr) => servesRecorder(nvr, { autoConnect: true }) };
  const on = service(video);
  const address = await on.streamAddress(REMOTE, '102');
  assert.equal(address.url, video.liveSource(REMOTE.id, '102'));
  assert.equal(address.path, 'CP Plus private 102');
  assert.deepEqual([...(await on.getSnapshot(REMOTE, '101'))], [0xff, 0xd8]);
});
