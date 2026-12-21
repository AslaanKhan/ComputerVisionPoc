import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLinkOpener } from '../public/js/link-opener.js';

const NVR = 'ab12cd34';
const tick = () => new Promise((r) => setTimeout(r, 1));

function setup(initial) {
  let snap = { nvrsLoaded: false, nvrs: [], cameras: {}, views: { status: 'loading', views: [] }, isDown: () => false, ...initial };
  const calls = [];
  const opener = createLinkOpener({
    snapshot: () => snap,
    onView: (id) => calls.push(['view', id]),
    onCamera: (ref) => calls.push(['camera', ref]),
    onRecorder: (id, refs) => calls.push(['recorder', id, refs.length]),
    onMissing: (message) => calls.push(['missing', message]),
  });
  return { opener, calls, update: (patch) => { snap = { ...snap, ...patch }; } };
}

test('a link waits until the recorders and the camera list are loaded, then opens once', async () => {
  // Arrange
  const { opener, calls, update } = setup();

  // Act
  opener.open({ kind: 'camera', nvrId: NVR, cameraNo: 4 });
  await tick();
  const before = calls.length;
  update({ nvrsLoaded: true, nvrs: [{ id: NVR }] });
  opener.check();
  await tick();
  const beforeCameras = calls.length;
  update({ cameras: { [NVR]: [{ cameraNo: 4 }] } });
  opener.check();
  await tick();
  opener.check();
  await tick();

  // Assert
  assert.equal(before, 0);
  assert.equal(beforeCameras, 0, "the camera list is needed too");
  assert.deepEqual(calls, [['camera', { nvrId: NVR, cameraNo: 4 }]]);
});

test('a link to a view opens it when the views are read; a missing one is explained', async () => {
  const { opener, calls, update } = setup({ views: { status: 'ready', views: [{ id: 'front' }] } });
  opener.open({ kind: 'view', viewId: 'front' });
  await tick();
  opener.open({ kind: 'view', viewId: 'gone' });
  await tick();
  update({});
  assert.deepEqual(calls[0], ['view', 'front']);
  assert.equal(calls[1][0], 'missing');
});

test('check() without a link does nothing, and several checks run the link once', async () => {
  const { opener, calls } = setup({ nvrsLoaded: true, nvrs: [{ id: NVR }], cameras: { [NVR]: [{ cameraNo: 1 }] } });
  opener.check();
  opener.open({ kind: 'recorder', nvrId: NVR });
  opener.check();
  opener.check();
  await tick();
  assert.deepEqual(calls, [['recorder', NVR, 1]]);
});

test('wall links: a recorder link asks before replacing an unsaved wall, and keeps it on Cancel', async () => {
  // Arrange
  const { createWallLinks } = await import('../public/js/link-opener.js');
  const unsaved = { viewId: null, dirty: false, tiles: [{ nvrId: 'ffffffff', cameraNo: 1 }], selectedSlot: 0, enlarged: null };
  const log = [];
  let answer = false;
  const state = {
    nvrsLoaded: true, nvrs: [{ id: NVR, name: 'Shop' }], cameras: { [NVR]: [{ cameraNo: 1 }] },
    views: { status: 'ready', views: [{ id: 'front', name: 'Front', shape: '4', layout: 4, tiles: [] }] }, health: {}, wall: unsaved,
  };
  const links = createWallLinks({
    getState: () => state,
    setWall: (wall) => log.push(['wall', wall.viewId, wall.tiles?.length]),
    confirm: async (opts) => { log.push(['ask', opts.title]); return answer; },
    openRecorder: (id) => log.push(['details', id]),
    showMessage: (kind, text) => log.push([kind, text]),
  });

  // Act
  links.open({ kind: 'recorder', nvrId: NVR });
  await tick(); await tick();
  const kept = [...log];
  log.length = 0;
  answer = true;
  links.open({ kind: 'recorder', nvrId: NVR });
  await tick(); await tick();

  // Assert
  assert.deepEqual(kept, [['ask', "Show Shop's cameras?"], ['details', NVR]], 'Cancel keeps the wall, details still open');
  assert.deepEqual(log, [['ask', "Show Shop's cameras?"], ['wall', null, 1], ['details', NVR]]);
});

test('wall links: no question when nothing would be lost, and a camera link never replaces the wall', async () => {
  const { createWallLinks } = await import('../public/js/link-opener.js');
  const log = [];
  const state = {
    nvrsLoaded: true, nvrs: [{ id: NVR, name: 'Shop' }], cameras: { [NVR]: [{ cameraNo: 1 }] },
    views: { status: 'ready', views: [{ id: 'front', name: 'Front', shape: '4', layout: 4, tiles: [] }] }, health: {},
    wall: { viewId: 'all', dirty: false, tiles: [], selectedSlot: 0, enlarged: null },
  };
  const links = createWallLinks({
    getState: () => state,
    setWall: (wall) => log.push(['wall', wall.viewId, Boolean(wall.enlarged)]),
    confirm: async () => { log.push(['ask']); return true; },
    openRecorder: () => {}, showMessage: () => {},
  });
  links.open({ kind: 'view', viewId: 'front' });
  await tick(); await tick();
  state.wall = { viewId: null, dirty: false, tiles: [{ nvrId: NVR, cameraNo: 1 }], selectedSlot: 0, enlarged: null };
  links.open({ kind: 'camera', nvrId: NVR, cameraNo: 1 });
  await tick(); await tick();
  assert.deepEqual(log, [['wall', 'front', false], ['wall', null, true]]);
});
