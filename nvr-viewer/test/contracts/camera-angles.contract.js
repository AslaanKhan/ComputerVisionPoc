// Contract of the other-angles repository (src/repos): pairs of cameras per recorder. The recorders
// 'ab12cd34' and 'ef56ab78' must exist where the storage needs them (Postgres).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { withRepo } from './harness.js';

const plain = (pairs) => pairs.map((p) => [...p]);

/** @param {string} label @param {import('./harness.js').RepoFactory} factory */
export function cameraAnglesContract(label, factory) {
  describe(`other-angles repository contract (${label})`, () => {
    test('a recorder starts with none', () => withRepo(factory, async ({ repo }) => {
      assert.deepEqual(plain(await repo.get('ab12cd34')), []);
    }));

    test('what is set is kept, for that recorder only, and replaced as a whole', () => withRepo(factory, async ({ repo, reopen }) => {
      await repo.set('ab12cd34', [[4, 13], [16, 18]]);
      assert.deepEqual(plain(await repo.get('ab12cd34')), [[4, 13], [16, 18]]);
      assert.deepEqual(plain(await repo.get('ef56ab78')), []);
      await repo.set('ab12cd34', [[1, 2]]);
      assert.deepEqual(plain(await (await reopen()).get('ab12cd34')), [[1, 2]]);
    }));

    test('removed with the recorder; removing nothing is fine', () => withRepo(factory, async ({ repo }) => {
      await repo.set('ab12cd34', [[1, 2]]);
      await repo.remove('ab12cd34');
      await repo.remove('ab12cd34');
      await repo.remove('00000000');
      assert.deepEqual(plain(await repo.get('ab12cd34')), []);
    }));
  });
}
