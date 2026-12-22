// Contract of the export-note repository: what each saved recording asked for (src/repos,
// user-management spec §5.2; in Postgres, columns of the clip).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { withRepo } from './harness.js';

const CLIP = 'rec_ab12cd34_101_20261221T100000_abc123';
const OTHER = 'rec_ab12cd34_101_20261221T110000_def456';
const note = (overrides = {}) => ({ cameraNo: 1, start: '2026-12-21T10:00:00', end: '2026-12-21T10:05:00', recorderName: 'Shop', ...overrides });

/** @param {string} label @param {import('./harness.js').RepoFactory} factory */
export function exportNotesContract(label, factory) {
  describe(`export-note repository contract (${label})`, () => {
    test('a note is read back cleaned, and survives a restart', () => withRepo(factory, async ({ repo, reopen }) => {
      // Act
      const saved = await repo.note(CLIP, { ...note(), extra: 'dropped', recorderName: 'Shop\u0007' });

      // Assert
      assert.equal(saved, true);
      assert.deepEqual({ ...(await repo.read(CLIP)) }, note());
      assert.deepEqual({ ...(await (await reopen()).read(CLIP)) }, note());
    }));

    test('madeBy: nothing for a user who asked for no save, or a bad id', () => withRepo(factory, async ({ repo }) => {
      await repo.note(CLIP, note());
      assert.deepEqual([...await repo.madeBy('00000000-0000-4000-8000-000000000000')], []);
      assert.deepEqual([...await repo.madeBy('not-a-user')], []);
    }));

    test('a bad clip id or a bad note is refused', () => withRepo(factory, async ({ repo }) => {
      assert.equal(await repo.note('../../etc/passwd', note()), false);
      assert.equal(await repo.note(CLIP, note({ cameraNo: 0 })), false);
      assert.equal(await repo.read('../../etc/passwd'), null);
      assert.equal(await repo.read(OTHER), null);
    }));

    test('onlyNew keeps a note already there; a plain note replaces it', () => withRepo(factory, async ({ repo }) => {
      await repo.note(CLIP, note({ containedSecs: 300, partial: false }));
      assert.equal(await repo.note(CLIP, note(), { onlyNew: true }), false);
      assert.equal((await repo.read(CLIP)).containedSecs, 300);
      assert.equal(await repo.note(CLIP, note()), true);
      assert.equal((await repo.read(CLIP)).containedSecs, undefined);
    }));

    test('forget removes a note; prune removes notes whose video is gone', () => withRepo(factory, async ({ repo }) => {
      // Arrange
      await repo.note(CLIP, note());
      await repo.note(OTHER, note());

      // Act
      await repo.forget(CLIP);
      await repo.note(CLIP, note());
      const pruned = await repo.prune(async (id) => id === CLIP);

      // Assert
      assert.equal(pruned, 1);
      assert.ok(await repo.read(CLIP));
      assert.equal(await repo.read(OTHER), null);
    }));

    test('how much a finished file holds keeps its tenths, and the first picture\'s time is kept', () => withRepo(factory, async ({ repo, reopen }) => {
      await repo.note(CLIP, note({ containedSecs: 12.3, partial: true, startedAt: '2026-12-21T10:00:02' }));
      assert.deepEqual({ ...(await (await reopen()).read(CLIP)) }, note({ containedSecs: 12.3, partial: true, startedAt: '2026-12-21T10:00:02' }));
    }));
  });
}
