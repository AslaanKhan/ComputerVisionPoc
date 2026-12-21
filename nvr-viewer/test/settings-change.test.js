// Settings changes with backup, read-back and undo, against fake recorders only (an in-memory
// CP Plus that answers configManager like the real one did in the save-unchanged capture, and an
// in-memory Hikvision ISAPI client). Nothing here reaches a real recorder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fieldOf, validateValue } from '../src/settings-change/fields.js';
import { fakeCpplus, fakeHikvision, NVR, serviceFor, until } from './helpers/settings-fakes.js';
import { getPath, setPath } from '../src/settings-change/cpplus-adapter.js';
import { IsapiError } from '../src/isapi/client.js';

test('CP Plus: one field changed, written back like the web page, kept on disk before the write, read back, undone', async () => {
  // Arrange
  const fake = fakeCpplus();
  const { changes, dir } = await serviceFor('cpplus', fake.session);
  // Act
  const done = await changes.change(NVR, { field: 'deviceName', value: 'Front office' });
  // Assert
  assert.equal(done.status, 'applied');
  assert.deepEqual([done.from, done.to, done.undoable], ['Office NVR', 'Front office', true]);
  const write = fake.state.calls.find(([m]) => m === 'configManager.setConfig');
  assert.deepEqual(Object.keys(write[1]), ['name', 'table', 'options'], 'same shape as the web page');
  assert.deepEqual(write[1], { name: 'General', table: { MachineName: 'Front office', LocalNo: 8 }, options: [] });
  assert.deepEqual(fake.state.calls[0], ['configManager.getConfig', { name: 'General', onlyLocal: false }]);
  const saved = JSON.parse(await readFile(path.join(dir, NVR.id, 'changes.json'), 'utf8'));
  assert.deepEqual(saved[0].before, { MachineName: 'Office NVR', LocalNo: 8 }, 'the document before the change is kept');
  assert.ok(!JSON.stringify(done).includes('LocalNo'), 'the answer carries no documents');

  const undone = await changes.undo(NVR, done.id);
  assert.equal(undone.status, 'undone');
  assert.equal(fake.tables.General.MachineName, 'Office NVR');
  await assert.rejects(changes.undo(NVR, done.id), /Only a change that was applied/);
  assert.equal((await changes.list(NVR))[0].status, 'undone');
});

test('CP Plus: undo is refused when the setting was changed again since', async () => {
  const fake = fakeCpplus();
  const { changes } = await serviceFor('cpplus', fake.session);
  const done = await changes.change(NVR, { field: 'overwrite', value: false });
  fake.tables.StorageGroup[0].OverWrite = true;
  await assert.rejects(changes.undo(NVR, done.id), (err) => err.code === 'CONFLICT');
  assert.equal((await changes.change(NVR, { field: 'overwrite', value: true })).status, 'unchanged');
});

test('CP Plus: camera settings use the channel, motion detection goes through setChannelConfig', async () => {
  const fake = fakeCpplus();
  const { changes } = await serviceFor('cpplus', fake.session);
  assert.equal((await changes.change(NVR, { field: 'brightness', cameraNo: 2, value: 55 })).status, 'applied');
  const color = fake.state.calls.filter(([, p]) => p?.name === 'VideoColor');
  assert.deepEqual(color[0][1], { name: 'VideoColor', onlyLocal: false, channel: 1 });
  assert.deepEqual(Object.keys(color[1][1]), ['name', 'table', 'options', 'channel']);
  assert.deepEqual(fake.perChannel.VideoColor[1], [{ Brightness: 55, Contrast: 50, Saturation: 50 }, { Brightness: 40, Contrast: 50, Saturation: 50 }], 'only the one field changed');

  assert.equal((await changes.change(NVR, { field: 'motion', cameraNo: 2, value: true })).status, 'applied');
  const motion = fake.state.calls.filter(([, p]) => p?.name === 'MotionDetect');
  assert.deepEqual(motion[0][1], { name: 'MotionDetect', onlyLocal: false, channel: -1 });
  assert.deepEqual(motion[1], ['configManager.setChannelConfig', { name: 'MotionDetect', table: [{ Enable: true, Level: 3 }], channels: [1], options: [] }]);

  assert.equal((await changes.change(NVR, { field: 'mainFps', cameraNo: 1, value: 20 })).status, 'applied');
  assert.deepEqual(fake.state.calls.filter(([, p]) => p?.name === 'Encode')[0][1], { name: 'Encode', onlyLocal: true, channel: 0 });
  assert.deepEqual(await changes.values(NVR, { cameraNo: 2 }), {
    cameraName: 'Yard', brightness: 55, contrast: 50, saturation: 50, dayNight: 1, motion: true, osdName: true, osdTime: false,
    mainFps: 15, mainBitrate: 1024, subFps: 25, subBitrate: 512, recordMode: 0, preRecord: 4,
  });
});

test('CP Plus: a value the recorder does not keep is put back; a refusal changes nothing', async () => {
  const fake = fakeCpplus({ keepOld: new Set(['HardDisk']), refuse: new Set(['Email']) });
  const { changes } = await serviceFor('cpplus', fake.session);
  const kept = await changes.change(NVR, { field: 'diskSleep', value: false });
  assert.equal(kept.status, 'reverted');
  assert.equal(fake.state.calls.filter(([m, p]) => m === 'configManager.setConfig' && p.name === 'HardDisk').length, 2, 'written, then the old table again');
  const refused = await changes.change(NVR, { field: 'emailAlerts', value: true });
  assert.equal(refused.status, 'failed');
  assert.equal(fake.tables.Email.Enable, false);
});

test('CP Plus: network settings need a confirmation, and a recorder that drops off is waited for', async () => {
  const fake = fakeCpplus({ drop: new Set(['DVRIP']) });
  const { changes } = await serviceFor('cpplus', fake.session);
  await assert.rejects(changes.change(NVR, { field: 'autoConnectPort', value: 7001 }), (err) => err.code === 'CONFIRM_REQUIRED' && /reached/.test(err.warning));
  assert.ok(!fake.state.calls.some(([m]) => m !== 'configManager.getConfig'), 'nothing written without the confirmation');

  const started = await changes.change(NVR, { field: 'autoConnectPort', value: 7001, confirm: true });
  assert.equal(started.status, 'reconnecting');
  assert.match(started.message, /reconnecting/);
  const settled = await until(async () => { const c = await changes.get(NVR, started.id); return c.status !== 'reconnecting' && c; });
  assert.equal(settled.status, 'applied');
  assert.equal(fake.tables.DVRIP.RegisterServer.Servers[0].Port, 7001);
});

test('CP Plus: a recorder that does not come back in time is reported plainly', async () => {
  const fake = fakeCpplus({ drop: new Set(['Network']) });
  // A fake clock: each poll moves time on, so the wait ends after a fixed number of polls under any load.
  let clock = 1_000_000;
  const engine = { reconnectWaitMs: 60_000, pollMs: 5_000, now: () => clock, sleep: async (ms) => { clock += ms; await new Promise((r) => setImmediate(r)); } };
  const { changes } = await serviceFor('cpplus', fake.session, { engine });
  fake.state.down = 0;
  const originalRpc = fake.session.rpc;
  fake.session.rpc = async (method, params) => {
    if (fake.state.calls.some(([m, p]) => m === 'configManager.setConfig' && p.name === 'Network')) throw new IsapiError('UNREACHABLE');
    return originalRpc(method, params);
  };
  const started = await changes.change(NVR, { field: 'ipAddress', value: '192.0.2.99', confirm: true });
  assert.equal(started.status, 'reconnecting');
  const settled = await until(async () => { const c = await changes.get(NVR, started.id); return c.status !== 'reconnecting' && c; }, 10_000);
  assert.equal(settled.status, 'not-back');
  assert.match(settled.message, /has not come back.*waited 60 s/);
});

test('CP Plus: changes stay off without NVR_APP_CPPLUS_WRITES, and bad values are refused', async () => {
  const fake = fakeCpplus();
  const off = (await serviceFor('cpplus', fake.session, { cpplusWrites: false })).changes;
  assert.deepEqual(off.fields(NVR), []);
  assert.match(off.reasonOff(NVR), /NVR_APP_CPPLUS_WRITES/);
  await assert.rejects(off.change(NVR, { field: 'deviceName', value: 'x' }), (err) => err.code === 'NOT_SUPPORTED');
  assert.equal(fake.state.calls.length, 0);

  const { changes } = await serviceFor('cpplus', fake.session);
  for (const [field, value, cameraNo] of [['brightness', 101, 1], ['brightness', 50, 0], ['deviceName', '<x>', 0], ['ipAddress', '300.1.1.1', 0], ['dayNight', 7, 1], ['nope', 1, 0]]) {
    await assert.rejects(changes.change(NVR, { field, value, cameraNo, confirm: true }), (err) => ['VALIDATION', 'NOT_FOUND'].includes(err.code), field);
  }
  assert.equal(validateValue(fieldOf('cpplus', 'gateway'), ' 192.0.2.1 ').value, '192.0.2.1');
  assert.throws(() => setPath({ a: 1 }, ['b'], 2), /does not have/);
  assert.throws(() => setPath({ a: 1 }, ['a'], '2'), /another form/);
  assert.equal(getPath({ a: [{ b: 3 }] }, ['a', 0, 'b']), 3);
});

test('CP Plus: a whole-settings backup is restored table by table, network parts only with a confirmation', async () => {
  const fake = fakeCpplus();
  const { changes } = await serviceFor('cpplus', fake.session);
  const backup = await changes.backup(NVR, { cameraNos: [1, 2] });
  assert.equal(backup.parts, 18);
  assert.equal((await changes.backupsOf(NVR))[0].parts, 18);
  fake.tables.General.MachineName = 'Changed';
  fake.tables.DVRIP.TCPPort = 25010;
  fake.perChannel.VideoColor[0][0].Brightness = 10;
  await assert.rejects(changes.restore(NVR, backup.id), (err) => err.code === 'CONFIRM_REQUIRED' && err.parts.includes('DVRIP'));
  const restored = await changes.restore(NVR, backup.id, { confirm: true });
  assert.deepEqual(restored.results.map((r) => [r.part, r.status]), [['General', 'restored'], ['VideoColor:1', 'restored'], ['DVRIP', 'restored']]);
  assert.ok(restored.safetyBackup, 'the settings before the restore are kept as a backup too');
  assert.equal(fake.tables.General.MachineName, 'Office NVR');
  assert.equal(fake.tables.DVRIP.TCPPort, 25001);
  const writes = fake.state.calls.filter(([m]) => m.startsWith('configManager.set'));
  assert.ok(writes.every(([, p]) => Array.isArray(p.options) && p.options.length === 0));
});

test('Hikvision: the same backup, read-back, undo and confirmation over ISAPI', async () => {
  const fake = fakeHikvision();
  const { changes } = await serviceFor('hikvision', fake.client);
  assert.deepEqual(changes.fields(NVR).filter((f) => f.scope === 'recorder').map((f) => f.id), ['deviceName', 'ipAddress', 'gateway', 'addressing']);
  const done = await changes.change(NVR, { field: 'motion', cameraNo: 2, value: true });
  assert.equal(done.status, 'applied');
  const [putPath, xml] = fake.puts[0];
  assert.equal(putPath, '/ISAPI/System/Video/inputs/channels/2/motionDetection');
  assert.equal(xml, '<MotionDetection xmlns="http://www.hikvision.com/ver20/XMLSchema"><enabled>true</enabled><MotionDetectionLayout><sensitivityLevel>60</sensitivityLevel></MotionDetectionLayout></MotionDetection>');
  assert.equal((await changes.undo(NVR, done.id)).status, 'undone');
  assert.match(fake.docs.get(putPath), /<enabled>false<\/enabled>/);

  await assert.rejects(changes.change(NVR, { field: 'ipAddress', value: '192.0.2.30' }), (err) => err.code === 'CONFIRM_REQUIRED');
  assert.equal((await changes.change(NVR, { field: 'ipAddress', value: '192.0.2.30', confirm: true })).status, 'applied');
  assert.deepEqual(await changes.values(NVR), { deviceName: 'Office', ipAddress: '192.0.2.30', gateway: '192.0.2.1', addressing: 'static' });
});

test('routes: fields and values, the confirmation warning, change, undo and backups; documents never sent', async () => {
  const { createApp } = await import('../src/app.js');
  const { createStore } = await import('../src/store.js');
  const { CONFIG } = await import('../src/config.js');
  const fake = fakeCpplus();
  const { changes } = await serviceFor('cpplus', fake.session);
  const store = await createStore(path.join(await mkdtemp(path.join(tmpdir(), 'nvr-sc-')), 'nvrs.json'));
  const nvr = await store.add({ name: 'Office', vendor: 'cpplus', host: '192.0.2.10', httpPort: 80, rtspPort: 554, useHttps: false, username: 'u', password: 'p' });
  const service = { listCameras: async () => [{ cameraNo: 1 }, { cameraNo: 2 }], forget() {} };
  const media = { status: () => ({ running: false }), target: () => null };
  const app = createApp({ store, service, media, publicDir: CONFIG.publicDir, settingsChanges: changes, logger: { info() {}, warn() {}, error() {} } });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.address().port}/api/nvrs/${nvr.id}`;
  const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  try {
    const fields = await call('GET', '/editable?camera=2&values=1');
    assert.equal(fields.body.data.values.brightness, 40);
    assert.ok(fields.body.data.fields.every((f) => f.scope === 'camera' && !('cpplus' in f)));
    const warn = await call('POST', '/changes', { field: 'tcpPort', value: 25002 });
    assert.equal(warn.status, 409);
    assert.equal(warn.body.code, 'CONFIRM_REQUIRED');
    assert.match(warn.body.warning, /fix it on site/);
    assert.equal((await call('POST', '/changes', { field: 'brightness', camera: 'x', value: 1 })).status, 400);
    const made = await call('POST', '/changes', { field: 'brightness', camera: 2, value: 60 });
    assert.equal(made.status, 201);
    assert.equal(made.body.data.status, 'applied');
    assert.equal((await call('GET', `/changes/${made.body.data.id}`)).body.data.to, 60);
    assert.equal((await call('POST', `/changes/${made.body.data.id}/undo`, {})).body.data.status, 'undone');
    const backup = await call('POST', '/settings-backups', {});
    assert.equal(backup.status, 201);
    const listed = await call('GET', '/settings-backups');
    assert.ok(!JSON.stringify(listed.body).includes('mail-secret'), 'backups are listed without their documents');
    assert.equal((await call('POST', `/settings-backups/${backup.body.data.id}/restore`, {})).body.data.results.length, 0);
    assert.ok(!JSON.stringify((await call('GET', '/changes')).body).includes('mail-secret'));
  } finally {
    await new Promise((r) => app.close(r));
  }
});
