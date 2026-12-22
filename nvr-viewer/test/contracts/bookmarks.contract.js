// Contract of the bookmark repository (src/repos, user-management spec §5.2). Reads are awaited:
// the JSON repository answers at once, the Postgres one with a promise. The recorders 'ab12cd34'
// and '00000000' must exist where the storage needs them (Postgres).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { BOOKMARK_ID_RE } from '../../src/bookmarks/validate.js';
import { steppingClock, withRepo } from './harness.js';

const T1 = '2026-12-22T10:00:00.000Z';
const T2 = '2026-12-22T11:00:00.000Z';
const mark = (overrides = {}) => ({ nvrId: 'ab12cd34', cameraNo: 1, start: '2026-12-21T10:00:00', end: null, note: 'gate', ...overrides });
const hasCode = (code) => (err) => err?.code === code;

/** @param {string} label @param {import('./harness.js').RepoFactory} factory */
export function bookmarksContract(label, factory) {
  describe(`bookmark repository contract (${label})`, () => {
    test('starts empty', () => withRepo(factory, async ({ repo }) => {
      assert.deepEqual([...await repo.list()], []);
      assert.equal(await repo.count(), 0);
      assert.equal(await repo.get('0123456789ab'), null);
      assert.equal(await repo.creatorOf('0123456789ab'), null);
    }));

    test('creatorOf: a bookmark added with no user in the scope has no known author', () => withRepo(factory, async ({ repo }) => {
      const added = await repo.add(mark());
      assert.equal(await repo.creatorOf(added.id), null);
    }));

    test('add stamps a new bookmark, and get, list and count find it', () => withRepo(factory, async ({ repo, reopen }) => {
      // Act
      const added = await repo.add(mark({ end: undefined }));

      // Assert
      assert.match(added.id, BOOKMARK_ID_RE);
      assert.equal(added.end, null);
      assert.equal(added.createdAt, T1);
      assert.equal(added.updatedAt, T1);
      assert.deepEqual(await repo.get(added.id), added);
      assert.equal(await repo.count(), 1);
      assert.deepEqual({ ...await (await reopen()).get(added.id) }, { ...added });
    }, { now: steppingClock(T1) }));

    test('list filters by recorder, camera and time, newest moment first', () => withRepo(factory, async ({ repo }) => {
      // Arrange
      const early = await repo.add(mark({ start: '2026-12-21T08:00:00' }));
      const late = await repo.add(mark({ start: '2026-12-21T12:00:00' }));
      await repo.add(mark({ cameraNo: 2 }));
      await repo.add(mark({ nvrId: '00000000' }));

      // Act
      const camera1 = await repo.list({ nvrId: 'ab12cd34', cameraNo: 1 });

      // Assert
      assert.deepEqual(camera1.map((b) => b.id), [late.id, early.id]);
      assert.equal((await repo.list()).length, 4);
    }));

    test('update changes the given fields and the time', () => withRepo(factory, async ({ repo }) => {
      const added = await repo.add(mark());
      const changed = await repo.update(added.id, { note: 'front gate', end: '2026-12-21T10:05:00' });
      assert.equal(changed.note, 'front gate');
      assert.equal(changed.end, '2026-12-21T10:05:00');
      assert.equal(changed.createdAt, T1);
      assert.equal(changed.updatedAt, T2);
    }, { now: steppingClock(T1, T2) }));

    test('update refuses an unknown bookmark and a range ending before it starts', () => withRepo(factory, async ({ repo }) => {
      const added = await repo.add(mark());
      await assert.rejects(repo.update('0123456789ab', { note: 'x' }), hasCode('NOT_FOUND'));
      await assert.rejects(repo.update(added.id, { end: '2026-12-21T09:00:00' }), hasCode('VALIDATION'));
      assert.equal((await repo.get(added.id)).end, null);
    }));

    test('remove answers true once, then false, and the removal lasts', () => withRepo(factory, async ({ repo, reopen }) => {
      const added = await repo.add(mark());
      assert.equal(await repo.remove(added.id), true);
      assert.equal(await repo.remove(added.id), false);
      assert.equal(await (await reopen()).count(), 0);
    }));

    test('overlapping adds are all kept', () => withRepo(factory, async ({ repo, reopen }) => {
      await Promise.all([1, 2, 3, 4].map((n) => repo.add(mark({ cameraNo: n }))));
      assert.equal(await repo.count(), 4);
      assert.equal(await (await reopen()).count(), 4);
    }));
  });
}
