// What someone sees who was given only live, or only recordings, on some cameras: Live and Home show the
// cameras they may watch, Recordings the recorders and cameras they may play.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allCameraRefs, mayWatch, playOnlyRecorders, watchable } from '../public/js/wall.js';
import { cameraBoard, storageOf } from '../public/js/home-model.js';
import { playableRecorders } from '../public/js/recordings-section.js';
import { createRecordingsApi } from '../public/js/recordings/rec-api.js';
import { allows } from '../public/js/caps.js';

const nvrs = [{ id: 'aaaaaaaa', name: 'Office' }, { id: 'bbbbbbbb', name: 'Shop' }];
const cameras = {
  aaaaaaaa: [{ cameraNo: 1, name: 'Gate', online: true, mayWatch: true, mayPlay: false }],
  bbbbbbbb: [{ cameraNo: 2, name: 'Till', online: true, mayWatch: false, mayPlay: true }],
};

test('a camera given for recordings only is not on the wall, in the Live list or on Home', () => {
  assert.deepEqual(allCameraRefs(nvrs, cameras), [{ nvrId: 'aaaaaaaa', cameraNo: 1 }]);
  assert.deepEqual(watchable(cameras).bbbbbbbb, []);
  assert.deepEqual(cameraBoard({ nvrs, cameras, health: {} }).map((r) => r.id), ['aaaaaaaa']);
});

test('a recorder with recordings only says so, and refused disks are not "Reading…" for ever', () => {
  assert.deepEqual([...playOnlyRecorders({ ...cameras, cccccccc: [] })], ['bbbbbbbb'], 'a recorder with no cameras is not one');
  assert.equal(storageOf({ state: 'error', data: null }).failed, true);
  assert.equal(storageOf({ state: 'loading', data: null }).failed, undefined);
});

test('a camera list that does not say (an older server) shows every camera', () => {
  assert.equal(mayWatch({ cameraNo: 1 }), true);
});

test('Recordings offers the recorders with something to play, and all of them when there is none', () => {
  const doc = { orgPerms: [], cameraPerms: { 'aaaaaaaa:1': ['live.view'], 'bbbbbbbb:2': ['playback.view'] } };
  assert.deepEqual(playableRecorders(nvrs, (perm, ref) => allows(doc, perm, ref)).map((n) => n.id), ['bbbbbbbb']);
  assert.equal(playableRecorders(nvrs, () => false).length, 2);
});

test('Recordings lists only the cameras that may be played', async () => {
  const api = createRecordingsApi({ cameras: async () => ({ cameras: [...cameras.aaaaaaaa, ...cameras.bbbbbbbb] }) });
  assert.deepEqual((await api.cameras('x')).map((c) => c.cameraNo), [2]);
});
