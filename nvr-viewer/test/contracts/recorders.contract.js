// Contract of the recorder repository (src/repos, user-management spec §5.2): what every
// implementation (JSON and Postgres) must do, seen from the callers. Reads are awaited: the JSON
// repository answers at once, the Postgres one with a promise.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { withRepo } from './harness.js';

const input = (overrides = {}) => ({
  name: 'Shop', vendor: 'hikvision', host: '10.0.0.2', httpPort: 80, rtspPort: 554, username: 'admin', password: 'pw', ...overrides,
});
const autoConnect = (overrides = {}) => input({ vendor: 'cpplus', host: '', registrationId: 'REG-1', ...overrides });
const FP1 = 'a'.repeat(64);
const FP2 = 'b'.repeat(64);
const FP3 = 'c'.repeat(64);
const FP4 = 'd'.repeat(64);
const isup = (overrides = {}) => input({ host: '', registrationId: 'DEV-1', username: '', password: '', isupKey: 'isup-key-1', ...overrides });

/**
 * @param {string} label  e.g. "JSON"
 * @param {import('./harness.js').RepoFactory} factory  the repository it opens also has the system
 *   methods (byDevice, getByPublicId, allForKeySync, allForScheduler) and onWrite
 */
export function recordersContract(label, factory) {
  const run = (fn) => withRepo(factory, fn);

  describe(`recorder repository contract (${label})`, () => {
    test('starts empty and answers null for an unknown id', () => run(async ({ repo }) => {
      assert.deepEqual([...await repo.list()], []);
      assert.equal(await repo.get('0badc0de'), null);
    }));

    test('add gives an 8-hex id and timestamps, and get and list find it', () => run(async ({ repo }) => {
      // Act
      const added = await repo.add(input());

      // Assert
      assert.match(added.id, /^[a-f0-9]{8}$/);
      assert.equal(added.createdAt, added.updatedAt);
      assert.ok(!Number.isNaN(Date.parse(added.createdAt)));
      assert.equal((await repo.get(added.id)).name, 'Shop');
      assert.deepEqual((await repo.list()).map((n) => n.id), [added.id]);
      assert.ok(Object.isFrozen(added));
    }));

    test('what was saved is read back after the repository is opened again', () => run(async ({ repo, reopen }) => {
      const added = await repo.add(input({ name: 'Kept' }));
      const again = await reopen();
      assert.deepEqual({ ...await again.get(added.id) }, { ...added });
    }));

    test('overlapping adds are all kept', () => run(async ({ repo, reopen }) => {
      const added = await Promise.all([1, 2, 3, 4, 5].map((n) => repo.add(input({ name: `R${n}` }))));
      assert.equal((await repo.list()).length, 5);
      assert.equal((await (await reopen()).list()).length, 5);
      assert.equal(new Set(added.map((a) => a.id)).size, 5);
    }));

    test('update keeps id and createdAt and always moves updatedAt forward', () => run(async ({ repo }) => {
      // Arrange
      const added = await repo.add(input());

      // Act
      const first = await repo.update(added.id, input({ name: 'Renamed' }));
      const second = await repo.update(added.id, input({ name: 'Again' }));

      // Assert
      assert.equal(first.id, added.id);
      assert.equal(first.createdAt, added.createdAt);
      assert.equal(first.name, 'Renamed');
      assert.ok(Date.parse(first.updatedAt) > Date.parse(added.updatedAt));
      assert.ok(Date.parse(second.updatedAt) > Date.parse(first.updatedAt));
      assert.equal((await repo.get(added.id)).name, 'Again');
    }));

    test('update of an unknown id answers null and changes nothing', () => run(async ({ repo }) => {
      await repo.add(input());
      assert.equal(await repo.update('0badc0de', input()), null);
      assert.equal((await repo.list()).length, 1);
    }));

    test('an edit keeps the approved certificate of the same recorder, and "" clears it', () => run(async ({ repo }) => {
      // Arrange
      const added = await repo.add(autoConnect());
      await repo.pinTls(added.id, FP1);

      // Act
      const kept = await repo.update(added.id, autoConnect({ name: 'Edited' }));
      const cleared = await repo.update(added.id, autoConnect({ tlsPin: '' }));

      // Assert
      assert.equal(kept.tlsPin, FP1);
      assert.equal(cleared.tlsPin, '');
    }));

    test('an edit to another Recorder ID drops the approved certificate', () => run(async ({ repo }) => {
      const added = await repo.add(autoConnect());
      await repo.pinTls(added.id, FP1);
      const moved = await repo.update(added.id, autoConnect({ registrationId: 'REG-2' }));
      assert.equal(moved.tlsPin, undefined);
    }));

    test('pinTls approves a certificate, drops the waiting list and keeps updatedAt', () => run(async ({ repo }) => {
      // Arrange
      const added = await repo.add(autoConnect());
      await repo.noteWaitingCertificate(added.id, { fingerprint: FP1, ip: '1.2.3.4', at: 1000 });

      // Act
      const pinned = await repo.pinTls(added.id, FP1);

      // Assert
      assert.equal(pinned.tlsPin, FP1);
      assert.equal(pinned.tlsWaiting, undefined);
      assert.equal(pinned.updatedAt, added.updatedAt);
      assert.equal(await repo.pinTls('0badc0de', FP1), null);
    }));

    test('noteWaitingCertificate counts attempts and keeps the latest three certificates', () => run(async ({ repo }) => {
      // Arrange
      const added = await repo.add(autoConnect());
      const seen = (fingerprint, at, ip = '1.2.3.4') => repo.noteWaitingCertificate(added.id, { fingerprint, ip, at });

      // Act
      await seen(FP1, 1_000);
      const repeat = await seen(FP1, 2_000);
      await seen(FP1, 70_000);
      await seen(FP2, 80_000);
      await seen(FP3, 90_000);
      const last = await seen(FP4, 100_000);

      // Assert
      assert.equal(repeat.tlsWaiting[0].attempts, 1, 'the same certificate and address within a minute is not written again');
      assert.deepEqual(last.tlsWaiting.map((w) => w.fingerprint), [FP2, FP3, FP4]);
      assert.equal(last.updatedAt, added.updatedAt);
    }));

    test('noteWaitingCertificate leaves a recorder with an approved certificate alone', () => run(async ({ repo }) => {
      const added = await repo.add(autoConnect());
      await repo.pinTls(added.id, FP1);
      const after = await repo.noteWaitingCertificate(added.id, { fingerprint: FP2, ip: '1.2.3.4', at: 1 });
      assert.equal(after.tlsWaiting, undefined);
      assert.equal(after.tlsPin, FP1);
      assert.equal(await repo.noteWaitingCertificate('0badc0de', { fingerprint: FP2, ip: '1.2.3.4', at: 1 }), null);
    }));

    test('forgetCertificate clears the pin and the waiting list, keeping updatedAt', () => run(async ({ repo }) => {
      const added = await repo.add(autoConnect());
      await repo.pinTls(added.id, FP1);
      const forgotten = await repo.forgetCertificate(added.id);
      assert.equal(forgotten.tlsPin, '');
      assert.equal(forgotten.tlsWaiting, undefined);
      assert.equal(forgotten.updatedAt, added.updatedAt);
      assert.equal(await repo.forgetCertificate('0badc0de'), null);
    }));

    test('remove answers true once, then false, and the removal lasts', () => run(async ({ repo, reopen }) => {
      const added = await repo.add(input());
      assert.equal(await repo.remove(added.id), true);
      assert.equal(await repo.remove(added.id), false);
      assert.equal(await repo.get(added.id), null);
      assert.equal(await (await reopen()).get(added.id), null);
    }));

    test('secrets are read back as saved, and an edit replaces them', () => run(async ({ repo, reopen }) => {
      const added = await repo.add(input({ password: 'first secret' }));
      await repo.update(added.id, input({ password: 'second secret' }));
      assert.equal((await (await reopen()).get(added.id)).password, 'second secret');
    }));

    test('byDevice finds the recorder that claimed a device ID over that connection', () => run(async ({ repo }) => {
      // Arrange
      const remote = await repo.add(autoConnect());
      const hikvision = await repo.add(isup());
      await repo.add(input({ registrationId: 'REG-9' }));

      // Act / Assert
      assert.equal((await repo.byDevice('autoconnect', 'REG-1'))?.id, remote.id);
      assert.equal((await repo.byDevice('isup', 'DEV-1'))?.id, hikvision.id);
      assert.equal(await repo.byDevice('isup', 'REG-1'), null);
      assert.equal(await repo.byDevice('autoconnect', 'REG-9'), null, 'a recorder with an address is reached directly');
    }));

    test('getByPublicId finds a recorder by its id, with its login; null for an unknown one', () => run(async ({ repo }) => {
      const added = await repo.add(input());
      const found = await repo.getByPublicId(added.id);
      assert.equal(found.name, 'Shop');
      assert.equal(found.password, 'pw');
      assert.equal(await repo.getByPublicId('0badc0de'), null);
    }));

    test('onWrite listeners hear adds, edits and removals, not certificate changes, until removed', () => run(async ({ repo }) => {
      // Arrange
      let heard = 0;
      const stop = repo.onWrite(() => { heard += 1; });
      const remote = await repo.add(autoConnect());

      // Act
      await repo.update(remote.id, autoConnect({ name: 'Renamed' }));
      await repo.noteWaitingCertificate(remote.id, { fingerprint: FP1, ip: '203.0.113.9', at: 1 });
      await repo.pinTls(remote.id, FP1);
      await repo.remove(remote.id);
      stop();
      await repo.add(input());

      // Assert
      assert.equal(heard, 3);
    }));

    test('allForKeySync lists the ISUP recorders with their keys', () => run(async ({ repo }) => {
      await repo.add(input());
      const hikvision = await repo.add(isup());
      const listed = await repo.allForKeySync();
      assert.deepEqual(listed.map((n) => [n.id, n.registrationId, n.isupKey]), [[hikvision.id, 'DEV-1', 'isup-key-1']]);
    }));

    test('allForScheduler lists every recorder with its login', () => run(async ({ repo }) => {
      const one = await repo.add(input({ name: 'One' }));
      const two = await repo.add(autoConnect({ name: 'Two' }));
      const listed = await repo.allForScheduler();
      assert.deepEqual(listed.map((n) => n.id).sort(), [one.id, two.id].sort());
      assert.ok(listed.every((n) => n.password === 'pw'));
    }));
  });
}
