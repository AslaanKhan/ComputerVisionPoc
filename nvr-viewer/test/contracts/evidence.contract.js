// Contract of the evidence repository: the pack records (src/repos, user-management spec §5.2).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { withRepo } from './harness.js';

const ID1 = 'ev_20261221T100000_ab12cd34';
const ID2 = 'ev_20261221T110000_ab12cd35';
const record = (id, overrides = {}) => ({
  id, clipId: 'rec_ab12cd34_101_20261221T100000_abc123', nvrId: 'ab12cd34', cameraNo: 1, stamp: '20261221T100000',
  state: 'done', step: '', watermark: false, exportedBy: 'Officer', createdAt: 1, finishedAt: 2, size: 10, files: [], error: '',
  ...overrides,
});
const byId = (a, b) => a.id.localeCompare(b.id);

/** @param {string} label @param {import('./harness.js').RepoFactory} factory */
export function evidenceContract(label, factory) {
  describe(`evidence repository contract (${label})`, () => {
    test('starts empty', () => withRepo(factory, async ({ repo }) => {
      assert.deepEqual(await repo.loadAll(), []);
    }));

    test('saved records are loaded back after a restart', () => withRepo(factory, async ({ repo, reopen }) => {
      // Act
      await repo.save(record(ID1));
      await repo.save(record(ID2, { state: 'waiting' }));

      // Assert
      const loaded = (await (await reopen()).loadAll()).sort(byId);
      assert.deepEqual(loaded, [record(ID1), record(ID2, { state: 'waiting' })]);
    }));

    test('saving again replaces the record whole', () => withRepo(factory, async ({ repo }) => {
      await repo.save(record(ID1, { state: 'building' }));
      await repo.save(record(ID1, { state: 'failed', error: 'gone' }));
      assert.deepEqual(await repo.loadAll(), [record(ID1, { state: 'failed', error: 'gone' })]);
    }));

    test('remove drops a record, and removing a missing one is fine', () => withRepo(factory, async ({ repo }) => {
      await repo.save(record(ID1));
      await repo.remove(ID1);
      await repo.remove(ID1);
      assert.deepEqual(await repo.loadAll(), []);
    }));

    test('a record with a bad id is refused', () => withRepo(factory, async ({ repo }) => {
      await assert.rejects(async () => repo.save(record('../../evil')));
    }));
  });
}
