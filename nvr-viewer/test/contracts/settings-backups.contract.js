// Contract of the settings-backup repository: change records and whole-settings snapshots per
// recorder (src/repos, user-management spec §5.2).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { withRepo } from './harness.js';

const NVR = 'ab12cd34';
const OTHER = 'ef56ab78';
const change = (id, status = 'applied') => ({ id, key: 'deviceName', status, before: '<doc/>' });
const snapshot = (id) => ({ id, at: id, items: [{ path: '/a', doc: '<a/>' }, { path: '/b', doc: '<b/>' }] });
const ids = (list) => list.map((r) => r.id);
/** Ids that sort by time, as the settings engine makes them. */
const idAt = (n) => `id-${String(n).padStart(4, '0')}`;

/** @param {string} label @param {import('./harness.js').RepoFactory} factory */
export function settingsBackupsContract(label, factory) {
  describe(`settings-backup repository contract (${label})`, () => {
    test('a recorder starts with no changes and no snapshots', () => withRepo(factory, async ({ repo }) => {
      assert.deepEqual(await repo.changes(NVR), []);
      assert.deepEqual(await repo.snapshots(NVR), []);
      assert.equal(await repo.change(NVR, idAt(1)), null);
      assert.equal(await repo.snapshot(NVR, idAt(1)), null);
    }));

    test('changes are listed newest first; the same id replaces in place', () => withRepo(factory, async ({ repo, reopen }) => {
      // Act
      await repo.saveChange(NVR, change(idAt(1)));
      await repo.saveChange(NVR, change(idAt(2)));
      await repo.saveChange(NVR, change(idAt(1), 'undone'));

      // Assert
      const again = await reopen();
      assert.deepEqual(ids(await again.changes(NVR)), [idAt(2), idAt(1)]);
      assert.equal((await again.change(NVR, idAt(1))).status, 'undone');
      assert.deepEqual(await again.changes(OTHER), []);
    }));

    test('at most 50 changes are kept per recorder', () => withRepo(factory, async ({ repo }) => {
      for (let n = 1; n <= 52; n += 1) await repo.saveChange(NVR, change(idAt(n)));
      const list = await repo.changes(NVR);
      assert.equal(list.length, 50);
      assert.equal(list[0].id, idAt(52));
    }));

    test('updateChange replaces a record from its current state; null leaves it', () => withRepo(factory, async ({ repo }) => {
      // Arrange
      await repo.saveChange(NVR, change(idAt(1), 'applying'));

      // Act
      const updated = await repo.updateChange(NVR, idAt(1), (r) => ({ ...r, status: 'applied' }));
      const left = await repo.updateChange(NVR, idAt(1), () => null);
      const missing = await repo.updateChange(NVR, idAt(9), (r) => r);

      // Assert
      assert.equal(updated.status, 'applied');
      assert.equal(left.status, 'applied');
      assert.equal(missing, null);
      assert.equal((await repo.change(NVR, idAt(1))).status, 'applied');
    }));

    test('overlapping change saves for one recorder are all kept', () => withRepo(factory, async ({ repo }) => {
      await Promise.all([1, 2, 3, 4].map((n) => repo.saveChange(NVR, change(idAt(n)))));
      assert.equal((await repo.changes(NVR)).length, 4);
    }));

    test('snapshots are listed newest first as summaries, and read whole by id', () => withRepo(factory, async ({ repo }) => {
      // Act
      await repo.saveSnapshot(NVR, snapshot(idAt(1)));
      await repo.saveSnapshot(NVR, snapshot(idAt(2)));

      // Assert
      const list = await repo.snapshots(NVR);
      assert.deepEqual(ids(list), [idAt(2), idAt(1)]);
      assert.equal(list[0].parts, 2);
      assert.equal(list[0].items, undefined, 'the list leaves the documents out');
      assert.deepEqual(await repo.snapshot(NVR, idAt(1)), snapshot(idAt(1)));
    }));

    test('at most 20 snapshots are kept per recorder', () => withRepo(factory, async ({ repo }) => {
      for (let n = 1; n <= 22; n += 1) await repo.saveSnapshot(NVR, snapshot(idAt(n)));
      const list = await repo.snapshots(NVR);
      assert.equal(list.length, 20);
      assert.equal(list[0].id, idAt(22));
      assert.equal(await repo.snapshot(NVR, idAt(1)), null);
    }));

    test('forget drops every change and snapshot of one recorder only', () => withRepo(factory, async ({ repo }) => {
      await repo.saveChange(NVR, change(idAt(1)));
      await repo.saveSnapshot(NVR, snapshot(idAt(1)));
      await repo.saveChange(OTHER, change(idAt(1)));
      await repo.forget(NVR);
      assert.deepEqual(await repo.changes(NVR), []);
      assert.deepEqual(await repo.snapshots(NVR), []);
      assert.equal((await repo.changes(OTHER)).length, 1);
    }));

    test('a bad recorder id is refused, and a bad change id finds nothing', () => withRepo(factory, async ({ repo }) => {
      await assert.rejects(async () => repo.changes('../etc'));
      assert.equal(await repo.change(NVR, '../../x'), null);
    }));
  });
}
