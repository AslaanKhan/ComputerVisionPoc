// A restore of all settings writes over earlier single changes: those must no longer offer an
// Undo (it would put back a value from before the restore). Also: every field maps to a part of
// the whole-settings backup. Fake recorders only (helpers/settings-fakes.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fieldsFor, fieldOf } from '../src/settings-change/fields.js';
import { partKey } from '../src/settings-change/part-keys.js';
import { cpplusBackupItems } from '../src/settings-change/cpplus-adapter.js';
import { hikvisionBackupItems } from '../src/settings-change/hikvision-adapter.js';
import { fakeCpplus, fakeHikvision, NVR, serviceFor } from './helpers/settings-fakes.js';

test('every changeable field names the backup part that holds it', () => {
  const cpKeys = new Set(cpplusBackupItems(fakeCpplus().session, [1, 2]).items.map((i) => i.key));
  for (const field of fieldsFor('cpplus')) assert.ok(cpKeys.has(partKey('cpplus', field, field.scope === 'camera' ? 2 : 0)), field.id);
  const hikKeys = new Set(hikvisionBackupItems(fakeHikvision().client, [1, 2]).items.map((i) => i.key));
  for (const field of fieldsFor('hikvision')) assert.ok(hikKeys.has(partKey('hikvision', field, field.scope === 'camera' ? 2 : 0)), field.id);
  assert.equal(partKey('cpplus', fieldOf('cpplus', 'brightness'), 2), 'VideoColor:2');
  assert.equal(partKey('cpplus', fieldOf('cpplus', 'motion'), 2), 'MotionDetect');
  assert.equal(partKey('hikvision', fieldOf('hikvision', 'brightness'), 1), 'image:1');
  assert.equal(partKey('hikvision', fieldOf('hikvision', 'ipAddress'), 0), 'network');
});

test('a restore marks the changes it wrote over as not undoable, and leaves the others alone', async () => {
  // Arrange: a backup, then a change on each camera; camera 2 is set back by hand, so the restore
  // writes only camera 1's picture settings.
  const fake = fakeCpplus();
  const { changes } = await serviceFor('cpplus', fake.session);
  const backup = await changes.backup(NVR, { cameraNos: [1, 2] });
  const cam1 = await changes.change(NVR, { field: 'brightness', cameraNo: 1, value: 60 });
  const cam2 = await changes.change(NVR, { field: 'brightness', cameraNo: 2, value: 45 });
  fake.perChannel.VideoColor[1][0].Brightness = 40;
  // Act
  const restored = await changes.restore(NVR, backup.id);
  // Assert
  assert.deepEqual(restored.results.map((r) => r.part), ['VideoColor:1']);
  const after1 = await changes.get(NVR, cam1.id);
  assert.deepEqual([after1.status, after1.undoable, after1.superseded], ['applied', false, true]);
  assert.equal(after1.message, "A restore of all settings wrote over this setting afterwards, so it can't be undone on its own.");
  await assert.rejects(changes.undo(NVR, cam1.id), (err) => err.code === 'CONFLICT' && /restore/.test(err.message));
  const after2 = await changes.get(NVR, cam2.id);
  assert.deepEqual([after2.undoable, after2.superseded], [true, false]);
  assert.equal(fake.perChannel.VideoColor[0][0].Brightness, 50);
});

test('Hikvision: a restore of the picture document supersedes the brightness change on that camera', async () => {
  const fake = fakeHikvision();
  fake.docs.set('/ISAPI/Image/channels/1', '<ImageChannel><id>1</id><Color><brightnessLevel>50</brightnessLevel></Color></ImageChannel>');
  const { changes } = await serviceFor('hikvision', fake.client);
  const backup = await changes.backup(NVR, { cameraNos: [1] });
  const done = await changes.change(NVR, { field: 'brightness', cameraNo: 1, value: 52 });
  assert.equal(done.undoable, true);
  const restored = await changes.restore(NVR, backup.id);
  assert.deepEqual(restored.results.map((r) => [r.part, r.status]), [['image:1', 'restored']]);
  assert.equal((await changes.get(NVR, done.id)).undoable, false);
});
