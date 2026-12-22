// Settings changes that end in the background (a recorder reconnecting after a network change)
// while the page asks for their status: a status read that started before the end must never
// overwrite the final status with "unknown". Deterministic: the store read is held on purpose,
// no real waits decide anything. Fake recorders only (helpers/settings-fakes.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createBackupStore } from '../src/settings-change/backup-store.js';
import { createSettingsChanges } from '../src/settings-change/engine.js';
import { cpplusAdapter, cpplusBackupItems } from '../src/settings-change/cpplus-adapter.js';
import { cpplusSerial } from '../src/settings-change/device-identity.js';
import { fakeCpplus, NVR } from './helpers/settings-fakes.js';

const tick = () => new Promise((r) => setImmediate(r));

/** A real store whose single-record reads can be held open until `release()`. */
function holdableStore(dir) {
  const store = createBackupStore(dir);
  let gate = null;
  return {
    store: {
      ...store,
      change: async (nvrId, id) => {
        const record = await store.change(nvrId, id);
        if (gate) await gate.promise;
        return record;
      },
    },
    hold() { let release; gate = { promise: new Promise((r) => { release = r; }) }; gate.release = release; },
    release() { const g = gate; gate = null; g.release(); },
  };
}

async function engineFor(fake, backups, clock) {
  return createSettingsChanges({
    connect: async () => ({ adapter: cpplusAdapter(fake.session), backupItems: (n) => cpplusBackupItems(fake.session, n), serial: () => cpplusSerial(fake.session) }),
    brandOf: () => 'cpplus',
    backups,
    now: () => clock.t,
    sleep: async (ms) => { clock.t += ms; await tick(); },
    reconnectWaitMs: 60_000, pollMs: 5_000, settleMs: 1,
  });
}

for (const [ending, setup] of [
  ['applied', (fake) => fake], // the recorder comes back with the new value
  ['not-back', (fake) => { // the recorder never comes back
    const rpc = fake.session.rpc;
    fake.session.rpc = async (method, params) => {
      if (fake.state.calls.some(([m, p]) => m === 'configManager.setConfig' && p.name === 'Network')) throw Object.assign(new Error('gone'), { code: 'UNREACHABLE' });
      return rpc(method, params);
    };
    return fake;
  }],
]) {
  test(`a status read that overlaps the end of a reconnect keeps the final status (${ending})`, async () => {
    // Arrange
    const fake = setup(fakeCpplus({ drop: new Set(['Network']) }));
    const held = holdableStore(await mkdtemp(path.join(tmpdir(), 'nvr-settings-')));
    const clock = { t: 1_000_000 };
    const changes = await engineFor(fake, held.store, clock);
    const started = await changes.change(NVR, { field: 'ipAddress', value: '192.0.2.99', confirm: true });
    assert.equal(started.status, 'reconnecting');
    // Act: a page read starts while reconnecting, and is held until the background wait is over.
    held.hold();
    const pageRead = changes.get(NVR, started.id);
    while (changes.isSettling(started.id)) await tick();
    held.release();
    const seen = await pageRead;
    // Assert
    assert.equal(seen.status, ending, 'the overlapping read answers with the final status');
    assert.equal((await changes.get(NVR, started.id)).status, ending, 'and did not overwrite it');
  });
}

test('the store reads a recorder\'s files only between its writes (read-after-write order, no read during a replace)', async () => {
  // Arrange
  const store = createBackupStore(await mkdtemp(path.join(tmpdir(), 'nvr-settings-')));
  const record = { id: 'abc123-0001', status: 'writing' };
  // Act: a write and reads issued together, none awaited before the next.
  const writes = [store.saveChange(NVR.id, record), store.saveChange(NVR.id, { ...record, status: 'applied' })];
  const read = store.change(NVR.id, record.id);
  const list = store.changes(NVR.id);
  // Assert: the reads waited for both writes.
  await Promise.all(writes);
  assert.equal((await read).status, 'applied');
  assert.deepEqual((await list).map((r) => r.status), ['applied']);
});
