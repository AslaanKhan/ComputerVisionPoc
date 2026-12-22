// The contract shared by the lists replaced as a whole (saved views, wall tours).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { steppingClock, withRepo } from './harness.js';

const T1 = '2026-12-22T10:00:00.000Z';
const T2 = '2026-12-22T11:00:00.000Z';

/**
 * @param {string} label  e.g. "views, JSON"
 * @param {import('./harness.js').RepoFactory} factory
 * @param {{ item: (id: string, name: string) => object }} sample  a valid list item
 */
export function listContract(label, factory, { item }) {
  describe(`list repository contract (${label})`, () => {
    test('starts empty', () => withRepo(factory, async ({ repo }) => {
      assert.deepEqual([...repo.list()], []);
    }));

    test('replace saves the list in order and stamps each item with the time', () => withRepo(factory, async ({ repo, reopen }) => {
      // Act
      const saved = await repo.replace([item('a', 'One'), item('b', 'Two')]);

      // Assert
      assert.deepEqual(saved.map((v) => v.id), ['a', 'b']);
      assert.ok(saved.every((v) => v.updatedAt === T1));
      assert.deepEqual(repo.list(), saved);
      assert.deepEqual((await reopen()).list().map((v) => ({ ...v })), saved.map((v) => ({ ...v })));
    }, { now: steppingClock(T1, T2) }));

    test('an unchanged item keeps its time; a changed one gets the new time', () => withRepo(factory, async ({ repo }) => {
      // Arrange
      await repo.replace([item('a', 'One'), item('b', 'Two')]);

      // Act
      const next = await repo.replace([item('a', 'One'), item('b', 'Renamed')]);

      // Assert
      assert.equal(next[0].updatedAt, T1);
      assert.equal(next[1].updatedAt, T2);
    }, { now: steppingClock(T1, T2) }));

    test('a time sent by the client is ignored', () => withRepo(factory, async ({ repo }) => {
      const saved = await repo.replace([{ ...item('a', 'One'), updatedAt: '1999-01-01T00:00:00.000Z' }]);
      assert.equal(saved[0].updatedAt, T1);
    }, { now: steppingClock(T1) }));

    test('overlapping replaces never interleave: the last one wins', () => withRepo(factory, async ({ repo, reopen }) => {
      await Promise.all([repo.replace([item('a', 'One')]), repo.replace([item('b', 'Two')])]);
      assert.deepEqual(repo.list().map((v) => v.id), ['b']);
      assert.deepEqual((await reopen()).list().map((v) => v.id), ['b']);
    }));

    test('an empty list can be saved', () => withRepo(factory, async ({ repo, reopen }) => {
      await repo.replace([item('a', 'One')]);
      await repo.replace([]);
      assert.deepEqual([...(await reopen()).list()], []);
    }));
  });
}
