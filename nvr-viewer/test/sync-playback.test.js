// Several cameras played together: the shared clock (sync-clock.js), the view (sync-view.js) and
// the server side of sub-stream playback (quality "sub").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLIP_TOLERANCE_SECS, DRIFT_SECS, MAX_RESYNCS, followerSeeks, resyncPlan, sharedPosition,
} from '../public/js/recordings/sync-clock.js';
import { createSyncView, defaultSelection, MAX_SYNC_CAMERAS, unionSegments } from '../public/js/recordings/sync-view.js';
import { installFakeDom } from './helpers/fake-dom.js';
import { hasSubRecording, playbackRtspPath, trackIdOf } from '../src/drivers/hikvision-recordings.js';
import { validatePlaybackRequest } from '../src/recordings/validate.js';
import { createNvrService } from '../src/nvr-service.js';
import { parseClock } from '../src/recordings/clock.js';

const START = parseClock('2026-12-21T10:15:00');
const ONE_MATCH = `<CMSearchResult><searchID>{X}</searchID><responseStatus>true</responseStatus><responseStatusStrg>OK</responseStatusStrg>
<numOfMatches>1</numOfMatches><matchList><searchMatchItem><trackID>502</trackID>
<timeSpan><startTime>2026-12-21T10:00:00Z</startTime><endTime>2026-12-21T11:00:00Z</endTime></timeSpan></searchMatchItem></matchList></CMSearchResult>`;
const NO_MATCH = '<CMSearchResult><responseStatus>true</responseStatus><responseStatusStrg>NO MATCHES</responseStatusStrg></CMSearchResult>';
const LOCAL = Object.freeze({
  id: '2b3c4d5e', updatedAt: 't1', host: '192.168.1.64', httpPort: 80, rtspPort: 554, username: 'admin', password: 'p@ss',
  vendor: 'hikvision', registrationId: '',
});
const REMOTE = Object.freeze({ ...LOCAL, id: '1a2b3c4d', host: '', username: '', password: '', registrationId: 'J13218363' });
const noCpplus = { registeredSession: () => null, acquire() { throw new Error('no'); }, release() {} };
const fakeGateway = { enabled: true, isConnected: async () => true, playbackReady: async () => true, clientFor: () => ({}) };

test('the shared clock is the camera furthest behind; nothing known, no clock', () => {
  assert.equal(sharedPosition([START + 5, null, START + 3]), START + 3);
  assert.equal(sharedPosition([null, undefined]), null);
  assert.equal(sharedPosition([]), null);
});

test('a camera that fell behind is restarted ahead by its start-up time, a few times at most', () => {
  const cams = [
    { position: START + 20, startupSecs: 2, resyncs: 0 },
    { position: START + 20 - DRIFT_SECS - 1, startupSecs: 2.6, resyncs: 0 },
    { position: START + 19, startupSecs: 1, resyncs: 0 },
  ];
  assert.deepEqual(resyncPlan(cams), [{ index: 1, at: START + 23 }]);
  assert.deepEqual(resyncPlan(cams.map((c) => ({ ...c, resyncs: MAX_RESYNCS }))), [], 'gentle on the upload');
  assert.deepEqual(resyncPlan([cams[0], { ...cams[1], position: null }]), [], 'not while one is starting');
  assert.deepEqual(resyncPlan([cams[1]]), [], 'one camera has nothing to follow');
});

test('saved videos follow the first one only when they are noticeably off', () => {
  assert.deepEqual(followerSeeks(10, [10.1, 9, 11]), [null, 10, 10]);
  assert.deepEqual(followerSeeks(10, [10 + CLIP_TOLERANCE_SECS * 2], CLIP_TOLERANCE_SECS * 4), [null]);
});

test('the view starts with online cameras, and one day bar covers every chosen camera', () => {
  assert.deepEqual(defaultSelection([{ cameraNo: 3, online: false }, { cameraNo: 2 }, { cameraNo: 1, online: true }]), [1, 2]);
  assert.deepEqual(defaultSelection([{ cameraNo: 4 }]), [4]);
  const found = { cameras: [{ segments: [{ start: 'a', end: 'b', type: 'motion' }] }, { segments: [{ start: 'c', end: 'd', type: 'continuous' }] }] };
  assert.deepEqual(unionSegments(found).map((s) => s.start), ['a', 'c']);
});

function fakeRecordingsApi() {
  const calls = [];
  return {
    calls,
    search: async (id, cameraNos, from, to) => {
      calls.push({ id, cameraNos, from, to });
      return { cameras: cameraNos.map((cameraNo) => ({ cameraNo, segments: [{ start: '2026-12-21T08:00:00', end: '2026-12-21T09:00:00', type: 'continuous' }] })) };
    },
    play: async () => { throw new Error('nothing plays until a moment is picked'); },
    stop: async () => undefined,
  };
}

test('the view searches the chosen cameras for the day and limits the choice to four', async () => {
  const restore = installFakeDom();
  try {
    const api = fakeRecordingsApi();
    const cameras = [1, 2, 3, 4, 5].map((cameraNo) => ({ cameraNo, name: `Cam ${cameraNo}`, online: true }));
    const view = createSyncView({ api, getContext: () => ({ nvrId: 'c0ffee01', date: '2026-12-21', cameras, support: { search: true, playback: true } }) });
    view.enter();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(api.calls[0], { id: 'c0ffee01', cameraNos: [1, 2], from: '2026-12-21T00:00:00', to: '2026-12-21T23:59:59' });
    const boxes = view.element.querySelectorAll('input');
    assert.equal(boxes.length, 5);
    for (const box of boxes.slice(2)) { box.checked = true; box.dispatch('change'); }
    await new Promise((r) => setImmediate(r));
    assert.equal(boxes[4].checked, false, `no more than ${MAX_SYNC_CAMERAS}`);
    assert.deepEqual(api.calls.at(-1).cameraNos, [1, 2, 3, 4]);
    assert.match(view.element.querySelector('.rec-sync-status').textContent, /at most 4|Click the bar/);
    assert.equal(view.element.querySelectorAll('figure').length, 4);
    view.leave();
    assert.equal(view.element.querySelectorAll('figure').length, 0, 'leaving stops and clears every camera');
  } finally {
    restore();
  }
});

test('the view says so where the recorder cannot play recordings', async () => {
  const restore = installFakeDom();
  try {
    const api = fakeRecordingsApi();
    const view = createSyncView({ api, getContext: () => ({ nvrId: 'c0ffee02', date: '2026-12-21', cameras: [{ cameraNo: 1 }, { cameraNo: 2 }], support: { search: false, playback: false } }) });
    view.enter();
    await new Promise((r) => setImmediate(r));
    assert.equal(api.calls.length, 0);
    assert.match(view.element.querySelector('.rec-sync-status').textContent, /isn't available yet/);
  } finally {
    restore();
  }
});

test('sub-stream recordings: track 02, one small search, and RTSP on that track', async () => {
  assert.equal(trackIdOf(5, 2), '502');
  assert.equal(playbackRtspPath(5, START, START + 60, 2), '/Streaming/tracks/502/?starttime=20261221T101500Z&endtime=20261221T101600Z');
  const bodies = [];
  const client = (page) => ({ postXml: async (path, xml) => { bodies.push(xml); return { body: Buffer.from(page) }; } });
  assert.equal(await hasSubRecording(client(ONE_MATCH), 5, START, START + 120), true);
  assert.match(bodies[0], /<trackID>502</);
  assert.match(bodies[0], /<maxResults>1</);
  assert.equal(await hasSubRecording(client(NO_MATCH), 5, START, START + 120), false);
  assert.equal(await hasSubRecording({}, 5, START, START + 120), false, 'a client that cannot search');
});

test('a play request may ask for the sub stream; anything else is refused', () => {
  assert.equal(validatePlaybackRequest({ camera: 1, start: '2026-12-21T10:15:00' }).value.quality, 'main');
  assert.equal(validatePlaybackRequest({ camera: 1, start: '2026-12-21T10:15:00', quality: 'sub' }).value.quality, 'sub');
  assert.match(validatePlaybackRequest({ camera: 1, start: '2026-12-21T10:15:00', quality: 'hd' }).error, /main or sub/);
});

test('the sub stream is used only on a Hikvision reached directly that kept it, checked once per hour', async () => {
  let searches = 0;
  const page = { now: ONE_MATCH };
  const clientFactory = () => ({ postXml: async () => { searches += 1; return { body: Buffer.from(page.now) }; } });
  const service = createNvrService({ clientFactory, cpplus: noCpplus, isup: fakeGateway });
  assert.equal(await service.playbackSubAvailable(LOCAL, 5, START), true);
  assert.equal(await service.playbackSubAvailable(LOCAL, 5, START + 60), true);
  assert.equal(searches, 1, 'remembered for the same hour');
  page.now = NO_MATCH;
  assert.equal(await service.playbackSubAvailable(LOCAL, 6, START), false);
  assert.equal(await service.playbackSubAvailable(REMOTE, 5, START), false, 'the ISUP gateway plays the main stream only');
  assert.equal(await service.playbackSubAvailable({ ...LOCAL, vendor: 'cpplus' }, 5, START), false);
  assert.equal(await service.playbackSource(LOCAL, { cameraNo: 5, start: START, end: START + 60, quality: 'sub' }),
    'rtsp://admin:p%40ss@192.168.1.64:554/Streaming/tracks/502/?starttime=20261221T101500Z&endtime=20261221T101600Z');
});
