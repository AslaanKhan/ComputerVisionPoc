// Contract of the live-alert repository: per-recorder alert settings (src/repos, user-management
// spec §5.2; in Postgres, a column of the recorder).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { withRepo } from './harness.js';

const NVR = 'ab12cd34';
const OTHER = 'ef56ab78';
const on = (types) => ({ enabled: true, types, changed: ['VMD'], backup: { triggers: '<x/>' } });

/** @param {string} label @param {import('./harness.js').RepoFactory} factory */
export function liveAlertsContract(label, factory) {
  describe(`live-alert repository contract (${label})`, () => {
    test('a recorder with no entry is off', () => withRepo(factory, async ({ repo }) => {
      assert.deepEqual(repo.get(NVR), { enabled: false, types: [], changed: [], backup: null });
      assert.equal(repo.enabled().size, 0);
    }));

    test('set replaces one recorder\'s entry, and it survives a restart', () => withRepo(factory, async ({ repo, reopen }) => {
      // Act
      await repo.set(NVR, on(['VMD', 'linedetection']));

      // Assert
      const again = await reopen();
      assert.deepEqual(again.get(NVR), on(['VMD', 'linedetection']));
      assert.deepEqual([...again.enabled().get(NVR)], ['VMD', 'linedetection']);
      assert.equal(again.get(OTHER).enabled, false);
    }));

    test('enabled lists only recorders with alerts on', () => withRepo(factory, async ({ repo }) => {
      await repo.set(NVR, on(['VMD']));
      await repo.set(OTHER, { ...on(['VMD']), enabled: false });
      assert.deepEqual([...repo.enabled().keys()], [NVR]);
    }));

    test('remove drops a recorder\'s entry', () => withRepo(factory, async ({ repo, reopen }) => {
      await repo.set(NVR, on(['VMD']));
      await repo.remove(NVR);
      assert.equal((await reopen()).get(NVR).enabled, false);
    }));

    test('overlapping sets for different recorders are all kept', () => withRepo(factory, async ({ repo, reopen }) => {
      await Promise.all([repo.set(NVR, on(['VMD'])), repo.set(OTHER, on(['VMD']))]);
      assert.equal((await reopen()).enabled().size, 2);
    }));
  });
}
