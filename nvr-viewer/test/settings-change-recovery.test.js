// Settings changes when things go wrong: the link breaking after a write, a failed undo, records
// left by an app that stopped, restores that stop part way, backups of another device, and
// addresses that cannot work. Fake recorders only (helpers/settings-fakes.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { IsapiError } from '../src/isapi/client.js';
import { createBackupStore } from '../src/settings-change/backup-store.js';
import { fieldOf, validateValue } from '../src/settings-change/fields.js';
import { fakeCpplus, NVR, serviceFor } from './helpers/settings-fakes.js';

const FAST = Object.freeze({ readRetryMs: 0, pollMs: 1 });

/**
 * The fake CP Plus behind a session whose calls can be broken on purpose:
 * `when(method, params)` returns 'link' (the link breaks, nothing reaches the recorder),
 * 'after' (the call reaches the recorder, then the link breaks) or undefined.
 */
function breakable(fake, when) {
  return {
    rpc: async (method, params) => {
      const what = when(method, params);
      if (what === 'link') throw new IsapiError('UNREACHABLE', 'Session is closed.');
      const reply = await fake.session.rpc(method, params);
      if (what === 'after') throw new IsapiError('UNREACHABLE', 'Session is closed.');
      return reply;
    },
  };
}
const isWrite = (method) => method.startsWith('configManager.set');

test('the link breaks on the read-back: the value is read again and, being the new one, counts as applied and undoable', async () => {
  // Arrange: the read-back and the first retry fail, the second retry answers.
  const fake = fakeCpplus();
  let failReads = 0;
  const session = breakable(fake, (m) => {
    if (isWrite(m)) { failReads = 2; return undefined; }
    if (m === 'configManager.getConfig' && failReads > 0) { failReads -= 1; return 'link'; }
    return undefined;
  });
  const { changes } = await serviceFor('cpplus', session, { engine: FAST });
  // Act
  const done = await changes.change(NVR, { field: 'brightness', cameraNo: 1, value: 70 });
  // Assert
  assert.equal(done.status, 'applied');
  assert.equal(done.undoable, true);
  assert.equal(fake.perChannel.VideoColor[0][0].Brightness, 70);
});

test('the link breaks during the write: still the old value means not applied; a recorder never readable ends as unknown', async () => {
  const fake = fakeCpplus();
  const session = breakable(fake, (m, p) => (isWrite(m) && p.name === 'HardDisk' ? 'link' : undefined));
  const { changes } = await serviceFor('cpplus', session, { engine: FAST });
  const kept = await changes.change(NVR, { field: 'diskSleep', value: false });
  assert.equal(kept.status, 'not-applied');
  assert.match(kept.message, /still has the previous value/);

  const gone = fakeCpplus();
  let down = false;
  const lost = breakable(gone, (m) => {
    if (down) return 'link';
    if (isWrite(m)) { down = true; return 'after'; }
    return undefined;
  });
  const other = (await serviceFor('cpplus', lost, { engine: FAST })).changes;
  const unknown = await other.change(NVR, { field: 'overwrite', value: false });
  assert.equal(unknown.status, 'unknown', 'a final status, not "writing"');
  assert.equal(unknown.undoable, false);
  assert.match(unknown.message, /not known whether the recorder kept it/);
});

test('the link breaks after a write the recorder took differently: the old document is put back', async () => {
  const fake = fakeCpplus();
  let mangle = true;
  const session = {
    rpc: async (method, params) => {
      if (isWrite(method) && params.name === 'General' && mangle) {
        mangle = false;
        await fake.session.rpc(method, { ...params, table: { ...params.table, MachineName: 'Garbled' } });
        throw new IsapiError('UNREACHABLE', 'Session is closed.');
      }
      return fake.session.rpc(method, params);
    },
  };
  const { changes } = await serviceFor('cpplus', session, { engine: FAST });
  const done = await changes.change(NVR, { field: 'deviceName', value: 'Front office' });
  assert.equal(done.status, 'reverted');
  assert.equal(fake.tables.General.MachineName, 'Office NVR');
});

test('a failed undo is a record of its own: the change stays applied and can be undone again', async () => {
  // Arrange
  const fake = fakeCpplus();
  let refuseUndo = false;
  const session = {
    rpc: async (method, params) => (refuseUndo && isWrite(method)
      ? { result: false, error: { code: 268959743, message: 'refused' } }
      : fake.session.rpc(method, params)),
  };
  const { changes } = await serviceFor('cpplus', session, { engine: FAST });
  const done = await changes.change(NVR, { field: 'deviceName', value: 'Front office' });
  // Act
  refuseUndo = true;
  const failed = await changes.undo(NVR, done.id);
  // Assert
  assert.equal(failed.status, 'failed');
  assert.equal(failed.undoOf, done.id);
  const original = await changes.get(NVR, done.id);
  assert.deepEqual([original.status, original.undoable], ['applied', true], 'the original is untouched');
  refuseUndo = false;
  const undone = await changes.undo(NVR, done.id);
  assert.deepEqual([undone.status, undone.undoOf], ['undone', done.id]);
  assert.equal((await changes.get(NVR, done.id)).status, 'undone', 'marked undone after the read-back');
  await assert.rejects(changes.undo(NVR, undone.id), (err) => err.code === 'CONFLICT');
  assert.equal(fake.tables.General.MachineName, 'Office NVR');
});

test('records left "writing" or "reconnecting" by an app that stopped end as unknown when read', async () => {
  const fake = fakeCpplus();
  const { changes, dir } = await serviceFor('cpplus', fake.session, { engine: FAST });
  const store = createBackupStore(dir);
  const base = { nvrId: NVR.id, fieldId: 'deviceName', label: 'Recorder name', cameraNo: 0, network: false, fromValue: 'a', toValue: 'b', at: 1 };
  await store.saveChange(NVR.id, { ...base, id: 'aaaaaa-1', status: 'writing' });
  await store.saveChange(NVR.id, { ...base, id: 'aaaaaa-2', status: 'reconnecting', network: true });
  const one = await changes.get(NVR, 'aaaaaa-1');
  assert.equal(one.status, 'unknown');
  assert.match(one.message, /app stopped/);
  const listed = await changes.list(NVR);
  assert.deepEqual(listed.map((c) => c.status), ['unknown', 'unknown']);
});

test('restore: a part that cannot be read now is not written; a broken link part way lists what was not reached', async () => {
  // Arrange: a backup of two cameras, then three parts changed on the recorder.
  const fake = fakeCpplus();
  let refuseEmail = false;
  let breakMotion = false;
  const session = {
    rpc: async (method, params) => {
      if (refuseEmail && method === 'configManager.getConfig' && params.name === 'Email') return { result: false, error: { code: 1, message: 'no' } };
      if (breakMotion && method === 'configManager.setChannelConfig' && params.channels[0] === 1) throw new IsapiError('UNREACHABLE', 'Session is closed.');
      return fake.session.rpc(method, params);
    },
  };
  const { changes } = await serviceFor('cpplus', session, { engine: FAST });
  const backup = await changes.backup(NVR, { cameraNos: [1, 2] });
  fake.tables.General.MachineName = 'Changed';
  fake.tables.MotionDetect[0].Enable = false;
  fake.tables.MotionDetect[1].Enable = true;
  fake.perChannel.VideoColor[0][0].Brightness = 10;
  fake.tables.Email.Enable = true;
  refuseEmail = true;
  breakMotion = true;
  // Act
  const restored = await changes.restore(NVR, backup.id);
  // Assert
  assert.deepEqual(restored.results.map((r) => [r.part, r.status]), [
    ['General', 'restored'], ['MotionDetect', 'failed'], ['VideoColor:1', 'not-written'], ['Email', 'not-read']]);
  assert.match(restored.results[1].message, /Written for 1 of 2 cameras/);
  assert.equal(fake.tables.Email.Enable, true, 'a part not read is not written');
  assert.equal(fake.tables.MotionDetect[0].Enable, true, 'camera 1 was written before the link broke');
  assert.equal(fake.perChannel.VideoColor[0][0].Brightness, 10);
  assert.ok(restored.safetyBackup);
});

test('a backup or a change of another device (other serial number) is never written; forgetting deletes the backups', async () => {
  const fake = fakeCpplus();
  const { changes, dir } = await serviceFor('cpplus', fake.session, { engine: FAST });
  const backup = await changes.backup(NVR, { cameraNos: [] });
  const done = await changes.change(NVR, { field: 'deviceName', value: 'Front office' });
  fake.tables.General.MachineName = 'Front office';
  fake.state.serial = 'ANOTHER-BOX';
  const writes = () => fake.state.calls.filter(([m]) => isWrite(m)).length;
  const before = writes();
  await assert.rejects(changes.restore(NVR, backup.id, { confirm: true }), (err) => err.code === 'DEVICE_CHANGED');
  await assert.rejects(changes.undo(NVR, done.id), (err) => err.code === 'DEVICE_CHANGED');
  assert.equal(writes(), before, 'nothing written');

  await changes.forget(NVR.id);
  await assert.rejects(access(path.join(dir, NVR.id)), /ENOENT/);
});

test('addresses that cannot work are refused; a gateway outside the subnet is named in the confirmation', async () => {
  const ip = fieldOf('cpplus', 'ipAddress');
  for (const bad of ['0.0.0.0', '255.255.255.255', '127.0.0.1', '224.0.0.5', '239.255.255.250', '240.0.0.1']) {
    assert.ok(validateValue(ip, bad).error, bad);
  }
  assert.equal(validateValue(fieldOf('cpplus', 'gateway'), '192.0.2.1').value, '192.0.2.1');

  const fake = fakeCpplus();
  fake.tables.Network.eth0.SubnetMask = '255.255.255.0';
  const { changes } = await serviceFor('cpplus', fake.session, { engine: FAST });
  await assert.rejects(changes.change(NVR, { field: 'gateway', value: '198.51.100.1' }),
    (err) => err.code === 'CONFIRM_REQUIRED' && /outside the recorder's subnet/.test(err.warning));
  await assert.rejects(changes.change(NVR, { field: 'gateway', value: '192.0.2.254' }),
    (err) => err.code === 'CONFIRM_REQUIRED' && !/subnet/.test(err.warning));
});

test('routes: removing a recorder deletes its backups; a new identity waits for Live alerts to be put back', async () => {
  const { createApp } = await import('../src/app.js');
  const { createStore } = await import('../src/store.js');
  const { CONFIG } = await import('../src/config.js');
  const fake = fakeCpplus();
  const { changes, dir } = await serviceFor('cpplus', fake.session, { engine: FAST });
  const store = await createStore(path.join(await mkdtemp(path.join(tmpdir(), 'nvr-life-')), 'nvrs.json'));
  const input = { name: 'Office', vendor: 'cpplus', host: '192.0.2.10', httpPort: 80, rtspPort: 554, useHttps: false, username: 'u', password: 'p' };
  const nvr = await store.add(input);
  const alertState = { changed: true, forgotten: [] };
  const alerts = {
    hasChanges: () => alertState.changed, forget: async (id) => { alertState.forgotten.push(id); },
    isIsup: () => false, talk: null, status: async () => ({ events: false, talk: false }),
  };
  const service = { listCameras: async () => [], forget() {} };
  const media = { status: () => ({ running: false }), target: () => null };
  const app = createApp({ store, service, media, publicDir: CONFIG.publicDir, settingsChanges: changes, alerts, logger: { info() {}, warn() {}, error() {} } });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.address().port}/api/nvrs/${nvr.id}`;
  const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  try {
    await changes.backup({ ...NVR, id: nvr.id }, { cameraNos: [] });
    assert.equal((await call('PUT', '', { ...input, name: 'Front office' })).status, 200, 'a new name is the same device');
    assert.deepEqual(alertState.forgotten, []);
    const moved = await call('PUT', '', { ...input, host: '192.0.2.11' });
    assert.deepEqual([moved.status, moved.body.code], [409, 'ALERTS_CHANGED']);
    assert.equal((await call('DELETE', '')).body.code, 'ALERTS_CHANGED');
    alertState.changed = false;
    assert.equal((await call('PUT', '', { ...input, host: '192.0.2.11' })).status, 200);
    assert.deepEqual(alertState.forgotten, [nvr.id], 'a new identity drops the alerts state');
    await assert.rejects(access(path.join(dir, nvr.id)), /ENOENT/, 'and the settings backups');
    await changes.backup({ ...NVR, id: nvr.id }, { cameraNos: [] });
    alertState.changed = true;
    assert.equal((await call('DELETE', '?force=1')).status, 200);
    await assert.rejects(access(path.join(dir, nvr.id)), /ENOENT/);
    assert.deepEqual(alertState.forgotten, [nvr.id, nvr.id]);
  } finally {
    await new Promise((r) => app.close(r));
  }
});
