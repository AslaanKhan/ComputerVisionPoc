// Settings changes on a recorder that shows a written value only after a few seconds, as the real
// CP Plus did with picture settings on 2026-12-22 (it passes them on to the camera): the app must
// wait for the new value instead of putting the old one back, and a restore must wait the same
// way. Fake recorders only (helpers/settings-fakes.js); nothing here reaches a real recorder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeCpplus, NVR, serviceFor } from './helpers/settings-fakes.js';

const writesOf = (fake, name) => fake.state.calls.filter(([m, p]) => m.startsWith('configManager.set') && p.name === name);

test('a value that shows only after a few reads counts as applied, is not put back, and undoes the same way', async () => {
  // Arrange: the old picture settings are still read twice after each write.
  const fake = fakeCpplus({ lag: { VideoColor: 2 } });
  const { changes } = await serviceFor('cpplus', fake.session);
  // Act
  const done = await changes.change(NVR, { field: 'brightness', cameraNo: 2, value: 42 });
  // Assert
  assert.equal(done.status, 'applied');
  assert.equal(done.undoable, true);
  assert.equal(writesOf(fake, 'VideoColor').length, 1, 'no second write putting the old value back');
  assert.equal(fake.perChannel.VideoColor[1][0].Brightness, 42);

  const undone = await changes.undo(NVR, done.id);
  assert.equal(undone.status, 'undone');
  assert.equal(fake.perChannel.VideoColor[1][0].Brightness, 40);
  assert.equal((await changes.list(NVR)).find((c) => c.id === done.id).status, 'undone');
});

test('a value that shows only after the app tried to put the old one back counts as applied, not as put back', async () => {
  // Arrange: more stale reads than the app tries (3), so the value never shows in time.
  const fake = fakeCpplus({ lag: { VideoColor: 5 } });
  const { changes } = await serviceFor('cpplus', fake.session, { engine: { settleTries: 3 } });
  // Act
  const done = await changes.change(NVR, { field: 'brightness', cameraNo: 1, value: 60 });
  // Assert: the recorder dropped the put-back (it was still showing the old value) and then
  // showed the new one: the change is applied and can be undone, not "put back".
  assert.equal(writesOf(fake, 'VideoColor').length, 2);
  assert.equal(fake.perChannel.VideoColor[0][0].Brightness, 60);
  assert.equal(done.status, 'applied');
  assert.match(done.message, /only after a while/);
  assert.equal(done.undoable, true);
});

test('restore: a part that shows only after a few reads is reported restored', async () => {
  // Arrange
  const fake = fakeCpplus({ lag: { VideoColor: 2 } });
  const { changes } = await serviceFor('cpplus', fake.session);
  const backup = await changes.backup(NVR, { cameraNos: [1, 2] });
  fake.perChannel.VideoColor[0][0].Brightness = 70;
  // Act
  const restored = await changes.restore(NVR, backup.id);
  // Assert
  assert.deepEqual(restored.results, [{ part: 'VideoColor:1', status: 'restored' }]);
  assert.equal(fake.perChannel.VideoColor[0][0].Brightness, 50);
});

test('restore: nothing is written when the safety backup could not read a part that would be written', async () => {
  // Arrange: after the restore's own comparison, the Encode table of camera 1 is refused once.
  const fake = fakeCpplus();
  const { changes } = await serviceFor('cpplus', fake.session);
  const backup = await changes.backup(NVR, { cameraNos: [1] });
  fake.perChannel.Encode[0].MainFormat[0].Video.FPS = 10;
  let encodeReads = 0;
  const rpc = fake.session.rpc;
  fake.session.rpc = async (method, params) => {
    if (method === 'configManager.getConfig' && params.name === 'Encode') {
      encodeReads += 1;
      if (encodeReads === 2) return { result: false, error: { code: 268959743, message: 'busy' } };
    }
    return rpc(method, params);
  };
  // Act + Assert
  await assert.rejects(changes.restore(NVR, backup.id), (err) => err.code === 'CONFLICT' && /could not all be backed up first.*Encode:1/.test(err.message));
  assert.equal(writesOf(fake, 'Encode').length, 0);
  assert.equal(fake.perChannel.Encode[0].MainFormat[0].Video.FPS, 10);
});
