// Page helpers for the parity steps: CP Plus controls that are switched off (0.1) and zoom in the
// recordings player (0.2). The picture zoom runs against a tiny fake DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NOT_YET_REASON, cameraWriteReason, settingsControls, settingsPatch } from '../public/js/write-gate.js';
import { NOT_OBSERVED_REASON } from '../src/drivers/observed-commands.js';
import { attachPictureZoom } from '../public/js/tile-tools.js';
import { ZOOM_MEDIA } from '../public/js/recordings/index.js';
import { FakeElement, installFakeDom } from './helpers/fake-dom.js';

test('the page and the server give the same reason', () => {
  assert.equal(NOT_YET_REASON, NOT_OBSERVED_REASON);
});

test('camera renames and edits are off for CP Plus only', () => {
  assert.equal(cameraWriteReason('cpplus'), NOT_YET_REASON);
  assert.equal(cameraWriteReason('hikvision'), '');
  assert.equal(cameraWriteReason(undefined), '');
});

test('settings controls follow the server\'s writeAccess', () => {
  assert.deepEqual(settingsControls(undefined), { name: true, ntp: true, save: true, note: '' }, 'older server: all on');
  assert.deepEqual(settingsControls({ deviceName: true, ntp: true, reason: '' }), { name: true, ntp: true, save: true, note: '' });
  const off = settingsControls({ deviceName: false, ntp: false, reason: 'why' });
  assert.deepEqual(off, { name: false, ntp: false, save: false, note: 'why' });
  assert.deepEqual(settingsControls({ deviceName: true, ntp: false }), { name: true, ntp: false, save: true, note: NOT_YET_REASON });
});

test('only the parts that can be changed are sent', () => {
  const values = { deviceName: 'Shop', ntp: { enable: true } };
  assert.deepEqual(settingsPatch(values, { name: true, ntp: true }), values);
  assert.deepEqual(settingsPatch(values, { name: false, ntp: true }), { ntp: { enable: true } });
  assert.deepEqual(settingsPatch(values, { name: false, ntp: false }), {});
});

test('picture zoom works on the recordings stage: wheel, buttons and reset', () => {
  const restore = installFakeDom();
  try {
    const stage = new FakeElement('div');
    stage.className = 'rec-stage';
    const frame = new FakeElement('iframe');
    frame.className = 'rec-frame';
    const status = new FakeElement('div');
    status.className = 'rec-status';
    stage.append(status, frame);

    const zoom = attachPictureZoom(stage, { media: ZOOM_MEDIA });
    const badge = stage.querySelector('.tile-zoom');
    assert.ok(badge, 'the reset badge is added');
    assert.equal(badge.hidden, true);

    zoom.zoomBy(2);
    assert.equal(zoom.scale(), 2);
    assert.match(frame.style.transform, /scale\(2\)/);
    assert.equal(status.style.transform, undefined, 'only the picture moves');
    assert.ok(stage.classList.contains('zoomed'));
    assert.equal(badge.hidden, false);

    stage.dispatch('wheel', { deltaY: -100, clientX: 200, clientY: 150 });
    assert.equal(zoom.scale(), 2.5);

    zoom.zoomBy(100);
    assert.equal(zoom.scale(), 8, 'capped');

    badge.dispatch('click');
    assert.equal(zoom.scale(), 1);
    assert.equal(frame.style.transform, '');
    assert.ok(!stage.classList.contains('zoomed'));
  } finally {
    restore();
  }
});

test('the wheel does nothing while no picture is in the stage', () => {
  const restore = installFakeDom();
  try {
    const stage = new FakeElement('div');
    const zoom = attachPictureZoom(stage, { media: ZOOM_MEDIA });
    stage.dispatch('wheel', { deltaY: -100, clientX: 10, clientY: 10 });
    assert.equal(zoom.scale(), 1);
  } finally {
    restore();
  }
});

test('live tiles still zoom their .tile-video by default', () => {
  const restore = installFakeDom();
  try {
    const tile = new FakeElement('div');
    const video = new FakeElement('iframe');
    video.className = 'tile-video';
    tile.append(video);
    attachPictureZoom(tile).zoomBy(1.25);
    assert.match(video.style.transform, /scale\(1\.25\)/);
  } finally {
    restore();
  }
});

test('the Record button shows what the tile is doing', async () => {
  const { clipButtonView, clipKey } = await import('../public/js/clip-recording.js');
  assert.equal(clipKey('0a1b2c3d', '101'), '0a1b2c3d:101');
  assert.equal(clipButtonView(undefined, 0).label, 'Record');
  assert.equal(clipButtonView(undefined, 0).recording, false);
  const rec = { id: 'x', startedAt: 1_000, maxSecs: 600 };
  const running = clipButtonView(rec, 66_000);
  assert.equal(running.label, '1:05');
  assert.equal(running.icon, 'stop');
  assert.match(running.title, /stops by itself after 10:00/);
  assert.equal(clipButtonView({ ...rec, starting: true }, 0).busy, true);
  assert.equal(clipButtonView({ ...rec, stopping: true }, 0).label, 'Saving…');
  assert.deepEqual(clipButtonView(undefined, 0, 'ffmpeg missing'), { icon: 'warning', label: 'Not recorded', title: 'ffmpeg missing', recording: false, busy: false });
});

test('clip durations read like a clock', async () => {
  const { clipDuration } = await import('../public/js/clips-api.js');
  assert.equal(clipDuration(0), '0:00');
  assert.equal(clipDuration(65.9), '1:05');
  assert.equal(clipDuration(3723), '1:02:03');
  assert.equal(clipDuration(-5), '0:00');
});

test('saved-video player: speeds from 1/8× to 8×, and frame steps', async () => {
  const { SPEEDS, nextSpeed, speedLabel, stepTime } = await import('../public/js/recordings/clip-viewer.js');
  assert.deepEqual(SPEEDS, [0.125, 0.25, 0.5, 1, 2, 4, 8]);
  assert.equal(speedLabel(0.125), '1/8×');
  assert.equal(speedLabel(1), '1×');
  assert.equal(speedLabel(8), '8×');
  assert.equal(nextSpeed(1, 1), 2);
  assert.equal(nextSpeed(1, -1), 0.5);
  assert.equal(nextSpeed(8, 1), 8);
  assert.equal(nextSpeed(0.125, -1), 0.125);
  assert.equal(nextSpeed(0.3, 1), 0.5, 'an odd speed goes to the next one in the list');
  assert.equal(nextSpeed(0.3, -1), 0.25);
  assert.equal(stepTime(10, 1, 60), 10.04);
  assert.equal(stepTime(0, -1, 60), 0);
  assert.equal(stepTime(60, 1, 60), 60);
  assert.equal(stepTime(5, 1, NaN), 5.04, 'no length known yet');
});

test('the export range is a span on the chosen day, at most the server limit', async () => {
  const { exportRange } = await import('../public/js/recordings/saved-videos.js');
  assert.deepEqual(exportRange('2026-12-21', '10:00', '10:05:30', 1800), { start: '2026-12-21T10:00:00', end: '2026-12-21T10:05:30' });
  assert.match(exportRange('2026-12-21', '10:05', '10:00', 1800).error, /after the start/);
  assert.match(exportRange('2026-12-21', '10:00', '11:00', 1800).error, /30 minutes/);
  assert.match(exportRange('2026-12-21', '', '10:00', 1800).error, /start and an end/);
  assert.match(exportRange('', '10:00', '10:01', 1800).error, /day/);
});

test('saved videos are labelled by recorder, camera and time', async () => {
  const { savedLabel } = await import('../public/js/recordings/saved-videos.js');
  const names = (id) => (id === '0a1b2c3d' ? 'Shop' : '');
  assert.equal(savedLabel({
    id: 'rec_0a1b2c3d_3_20261221T100000_abcdef', kind: 'rec', nvrId: '0a1b2c3d', source: 3,
    meta: { cameraNo: 3, start: '2026-12-21T10:00:00', end: '2026-12-21T10:05:00' },
  }, names), 'Shop · Camera 3, 2026-12-21 10:00:00 to 10:05:00');
  assert.equal(savedLabel({ id: 'live_ffffffff_102_20261221T093000_abcdef', kind: 'live', nvrId: 'ffffffff', source: 102 }, names),
    'Live clip, stream 102 (2026-12-21 09:30)');
});

test('a saved recording still has a label after a restart (no details kept): from its id', async () => {
  const { savedLabel } = await import('../public/js/recordings/saved-videos.js');
  const names = (id) => (id === '0a1b2c3d' ? 'Shop' : '');
  assert.equal(savedLabel({ id: 'rec_0a1b2c3d_3_20261221T100000_abcdef', kind: 'rec', nvrId: '0a1b2c3d', source: 3, meta: {} }, names),
    'Shop · Camera 3, 2026-12-21 10:00:00');
  assert.equal(savedLabel({ id: 'rec_0a1b2c3d_3_20261221T100000_abcdef', kind: 'rec', nvrId: '0a1b2c3d', source: 3 }, names),
    'Shop · Camera 3, 2026-12-21 10:00:00');
});

test('a clip that ended without this page stopping it is offered for download, not lost', async () => {
  const { clipButtonView, endedView } = await import('../public/js/clip-recording.js');
  const saved = endedView({ id: 'live_0a1b2c3d_101_20261221T101500_abcdef', state: 'done', size: 2048 });
  assert.equal(saved.offer, 'live_0a1b2c3d_101_20261221T101500_abcdef');
  assert.match(saved.text, /another tab|length/);
  const view = clipButtonView(undefined, 0, '', saved);
  assert.deepEqual({ icon: view.icon, label: view.label, recording: view.recording, busy: view.busy },
    { icon: 'download-simple', label: 'Download', recording: false, busy: false });
  assert.equal(view.title, saved.text);
  const lost = endedView({ id: 'x', state: 'failed', error: 'No video arrived. Try again in a moment.' });
  assert.equal(lost.offer, null);
  assert.match(lost.text, /No video arrived/);
  assert.equal(endedView({ id: 'x', state: 'done', size: 0 }).offer, null, 'nothing to download');
});
