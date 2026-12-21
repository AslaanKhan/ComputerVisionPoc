// CP Plus health and settings, read only: only the reads the recorder's web page was seen sending
// (exact method and parameters), answers parsed defensively, secrets never copied. Fakes only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clockNow, NOT_AVAILABLE, readCpplusCameraSettings, readCpplusHealth,
} from '../src/drivers/cpplus-health.js';
import {
  parseDisks, parseImage, parseMotion, parseNetwork, parseOverlays, parseRecordPlan, parseRemoteAccess, parseStorage,
} from '../src/drivers/cpplus-settings-parse.js';
import { createNvrService } from '../src/nvr-service.js';
import { IsapiError } from '../src/isapi/client.js';

const day = (mask) => [`${mask} 00:00:00-24:00:00`, ...Array(5).fill('0 00:00:00-24:00:00')];
const week = (mask) => [...Array(7).fill(day(mask)), day(0)];

/** Answers in the shapes seen in the capture (values made up; secrets planted to prove they are dropped). */
const CONFIG_TABLES = {
  RemoteChannel: [{}, {}],
  ChannelTitle: [{ Name: 'Gate' }, { Name: 'Yard' }],
  General: { MachineName: 'Office NVR', LocalNo: 8 },
  StorageGroup: [{ FileHoldTime: 0, Name: 'ReadWrite', OverWrite: true }],
  HardDisk: { SleepEnable: true },
  Record: [{ PreRecord: 4, Stream: 0, TimeSection: week(1) }, { PreRecord: 4, Stream: 0, TimeSection: week(6) }],
  RecordMode: [{ Mode: 0, ModeExtra1: 2, ModeExtra2: 2 }, { Mode: 2, ModeExtra1: 2, ModeExtra2: 2 }],
  Network: {
    DefaultInterface: 'eth0', Hostname: 'NVR',
    eth0: { DefaultGateway: '192.0.2.1', DhcpEnable: false, DnsServers: ['192.0.2.53'], IPAddress: '192.0.2.10', SubnetMask: '255.255.255.0', PhysicalAddress: '00:11:22:33:44:55' },
  },
  DVRIP: { TCPPort: 25001, UDPPort: 25002, MaxConnections: 128, RegisterServer: { Enable: true, DeviceID: 'site-1', Servers: [{ Address: '203.0.113.7', Port: 7000 }] } },
  DDNS: [{ Protocol: 'CP Plus DDNS', Enable: true, HostName: 'site.example', UserName: 'ddns-user', Password: 'ddns-secret' }, { Protocol: 'NO-IP DDNS', Enable: false }],
  Email: { Enable: true, Address: 'smtp.example', Port: 587, TlsEnable: true, UserName: 'mail-user', Password: 'mail-secret', Receivers: ['a@example.com', 'b@example.com'] },
  Encode: { MainFormat: [{ VideoEnable: true, Video: { Compression: 'H.265', Width: 1920, Height: 1080, FPS: 15, BitRate: 1024, BitRateControl: 'CBR' } }], ExtraFormat: [{ VideoEnable: true, Video: { Compression: 'H.265', Width: 640, Height: 360, FPS: 25, BitRate: 512, BitRateControl: 'VBR' } }], VideoConfigurationToken: 'tok' },
  VideoColor: [{ Brightness: 50, Contrast: 45, Saturation: 55, Hue: 50 }],
  VideoInOptions: { DayNightColor: 1, Backlight: 0 },
  MotionDetect: [{ Enable: true, MotionDetectWindow: [{ Sensitive: 60 }] }, { Enable: false, Level: 3 }],
  VideoWidget: [{}, { ChannelTitle: { EncodeBlend: true }, TimeTitle: { EncodeBlend: true, ShowWeek: true }, CustomTitle: [{ EncodeBlend: true, Text: 'Gate 1' }, { EncodeBlend: false, Text: 'hidden' }] }],
};

const OTHER = {
  'LogicDeviceManager.getCameraState': { states: [{ channel: 0, connectionState: 'Connected' }, { channel: 1, connectionState: 'Disconnected' }] },
  'StorageDeviceManager.getDeviceInfos': {
    device: [{ Name: '/dev/sda', Module: 'WD23PURZ', State: 'Running', Capacity: 2000e9, SerialNo: 'DISK-SN',
      Partitions: [{ Group: 'ReadWrite', Status: 'LvAvailable', Total: 1000e9, Remain: 400e9 }, { Group: 'ReadWrite', Status: 'LvAvailable', Total: 1000e9, Remain: 100e9 }] }],
  },
  'magicBox.getSerialNo': { sn: 'SN-1' },
  'magicBox.getDeviceType': { type: 'CP-UNR-4K2041-V4' },
  'magicBox.getSoftwareVersion': { version: { Version: '4.001', BuildDate: '2025-01-01' } },
  'magicBox.getMachineName': { name: 'Office NVR' },
  'global.getCurrentTime': { time: '2026-12-21 21:45:11', utc: 1797869711 },
  'log.startFind': { token: 1 },
  'log.doSeekFind': { items: [{ Time: '2026-12-21 11:37:53', Type: 'Over Temperature', Detail: 'Location:CPU\nTemperature:80.00 ℃\n' }] },
  'log.stopFind': {},
  'userManager.getGroupInfoAll': [{ AuthorityList: ['Monitor_01'], Id: 1, Memo: 'administrator group', Name: 'admin' }, { Id: 2, Memo: 'user group', Name: 'user' }],
  'DVRIP.getAutoRegisterState': { States: [{ Ip: '203.0.113.7', IsOnline: true, Port: 7000 }] },
};

/** Exactly what the web page sent (params as observed) plus the reads already proven on the link. */
const OBSERVED = new Set([
  ...['General', 'StorageGroup', 'HardDisk', 'Record', 'RecordMode', 'Network', 'DVRIP', 'DDNS', 'Email']
    .map((name) => JSON.stringify(['configManager.getConfig', { name, onlyLocal: false }])),
  JSON.stringify(['StorageDeviceManager.getDeviceInfos', { volume: 'InvidualPhysicalVolume' }]),
  JSON.stringify(['global.getCurrentTime', null]),
  JSON.stringify(['userManager.getGroupInfoAll', null]),
  JSON.stringify(['DVRIP.getAutoRegisterState', {}]),
  JSON.stringify(['configManager.getConfig', { name: 'Encode', onlyLocal: true, channel: 1 }]),
  JSON.stringify(['configManager.getConfig', { name: 'VideoColor', onlyLocal: false, channel: 1 }]),
  JSON.stringify(['configManager.getConfig', { name: 'VideoInOptions', onlyLocal: false, channel: 1 }]),
  JSON.stringify(['configManager.getConfig', { name: 'MotionDetect', onlyLocal: false, channel: -1 }]),
  JSON.stringify(['configManager.getConfig', { name: 'VideoWidget', onlyLocal: true }]),
]);
const PROVEN = /^(LogicDeviceManager\.getCameraState|magicBox\.get(SerialNo|DeviceType|SoftwareVersion|MachineName)|log\.(startFind|doSeekFind|stopFind))$/;
const PROVEN_CONFIG = new Set(['RemoteChannel', 'ChannelTitle', 'Encode']);

function fakeSession({ refuse = new Set(), dropAfter = null } = {}) {
  const calls = [];
  return {
    calls,
    rpc: async (method, params) => {
      calls.push([method, params]);
      const what = method === 'configManager.getConfig' ? params.name : method;
      if (dropAfter && calls.length > dropAfter) throw new IsapiError('UNREACHABLE', 'Session is closed.');
      if (refuse.has(what)) return { result: false, error: { code: 268959743, message: 'Unknown error' } };
      if (method === 'configManager.getConfig') return { result: true, params: { table: CONFIG_TABLES[params.name] } };
      if (method in OTHER) return { result: true, params: OTHER[method] };
      throw new Error(`unexpected ${method}`);
    },
  };
}

const sentOnlyObserved = (calls) => calls.every(([method, params]) => OBSERVED.has(JSON.stringify([method, params]))
  || PROVEN.test(method) || (method === 'configManager.getConfig' && PROVEN_CONFIG.has(params?.name) && params.onlyLocal === undefined));

test('CP health: disks, recorder, log, record plan, storage, groups, network and remote access, from observed reads only', async () => {
  // Arrange
  const session = fakeSession();
  // Act
  const { vendor, sections: s } = await readCpplusHealth(session, { now: new Date(2026, 11, 21, 12, 0, 0) });
  // Assert
  assert.equal(vendor, 'cpplus');
  assert.ok(sentOnlyObserved(session.calls), JSON.stringify(session.calls));
  assert.ok(session.calls.every(([m]) => !/set|destroy|start(?!Find)|attach/i.test(m.split('.').at(-1))), 'reads only');
  assert.deepEqual(s.cameras.data, [{ cameraNo: 1, name: 'Gate', online: true }, { cameraNo: 2, name: 'Yard', online: false }]);
  assert.deepEqual(s.disks.data, [{ id: '/dev/sda', name: '/dev/sda · WD23PURZ', status: 'Running', healthy: true, capacityBytes: 2000e9, freeBytes: 500e9, group: 'ReadWrite' }]);
  assert.deepEqual(s.system.data, { name: 'Office NVR', model: 'CP-UNR-4K2041-V4', serialNumber: 'SN-1', firmware: '4.001', clock: '2026-12-21 21:45:11' });
  assert.equal(s.recorderLog.data.events[0].category, 'temperature');
  assert.deepEqual(s.storage.data, { overwrite: true, keepDays: null, diskSleep: true });
  assert.deepEqual(s.recordSchedules.data.map((p) => [p.cameraNo, p.mode, p.modes, p.loop]), [
    [1, 'By schedule', ['Continuous'], true], [2, 'Off', [], true]]);
  assert.deepEqual(s.users.data, [{ name: 'admin', memo: 'administrator group' }, { name: 'user', memo: 'user group' }]);
  assert.deepEqual(s.network.data[0], { id: 'eth0', ip: '192.0.2.10', mask: '255.255.255.0', addressing: 'fixed', gateway: '192.0.2.1', dns: ['192.0.2.53'], speed: null, mac: '00:11:22:33:44:55' });
  const remote = s.remoteAccess.data;
  assert.equal(remote.tcpPort, 25001);
  assert.deepEqual(remote.autoConnect, { enabled: true, servers: [{ address: '203.0.113.7', port: 7000 }], online: [{ address: '203.0.113.7', port: 7000, online: true }] });
  assert.deepEqual(remote.ddns[0], { protocol: 'CP Plus DDNS', enabled: true, host: 'site.example' });
  assert.deepEqual(remote.email, { enabled: true, server: 'smtp.example', port: 587, security: 'TLS', receivers: 2 });
  const out = JSON.stringify(s);
  for (const secret of ['ddns-secret', 'ddns-user', 'mail-secret', 'mail-user', 'Monitor_01', 'a@example.com', 'DISK-SN']) assert.ok(!out.includes(secret), secret);
  assert.equal(clockNow(new Date(2026, 11, 21, 12, 0, 0)), Date.UTC(2026, 11, 21, 12, 0, 0) / 1000);
});

test('CP health: a read the recorder refuses says so and the rest still comes; a lost link stops the asking', async () => {
  const refused = await readCpplusHealth(fakeSession({ refuse: new Set(['StorageDeviceManager.getDeviceInfos', 'Email']) }));
  assert.deepEqual(refused.sections.disks, { available: false, reason: NOT_AVAILABLE });
  assert.equal(refused.sections.network.available, true);
  assert.equal(refused.sections.remoteAccess.data.email, null, 'e-mail left out, the rest of remote access shown');

  const session = fakeSession({ dropAfter: 6 });
  const lost = await readCpplusHealth(session);
  assert.equal(lost.sections.users.available, false);
  assert.match(lost.sections.remoteAccess.reason, /^Not read: /);
  const methods = session.calls.map(([m, p]) => p?.name ?? m);
  for (const later of ['Record', 'userManager.getGroupInfoAll', 'Network', 'DVRIP']) assert.ok(!methods.includes(later), `${later} not asked after the link went`);
});

test('CP camera settings: streams, picture, motion and text on the picture of the chosen camera', async () => {
  const session = fakeSession();
  const { cameraNo, sections: s } = await readCpplusCameraSettings(session, 2);
  assert.equal(cameraNo, 2);
  assert.ok(sentOnlyObserved(session.calls), JSON.stringify(session.calls));
  assert.deepEqual(s.encoding.data.main, { enabled: true, codec: 'H.265', width: 1920, height: 1080, fps: 15, bitrateKbps: 1024, bitrateMode: 'CBR' });
  assert.equal(s.encoding.data.sub.width, 640);
  assert.deepEqual(s.image.data, { brightness: 50, contrast: 45, saturation: 55, dayNight: 'Automatic', wdr: '', backlight: false });
  assert.deepEqual(s.motion.data, { enabled: false, sensitivity: 3 });
  assert.deepEqual(s.overlays.data, { channelName: true, dateTime: true, dateStyle: 'With weekday', texts: ['Gate 1'] });
  assert.ok(!JSON.stringify(s).includes('tok'), 'tokens are not copied');
});

test('CP parsers take what they know from odd answers and never throw', () => {
  for (const bad of [null, undefined, 'x', 3, [], {}]) {
    assert.deepEqual(parseDisks(bad), []);
    assert.deepEqual(parseNetwork(bad), []);
    assert.deepEqual(parseRecordPlan(bad, bad), []);
    assert.equal(parseStorage(bad, bad).overwrite, null);
    assert.equal(parseImage(bad, bad).brightness, null);
    assert.equal(parseMotion(bad, 0).enabled, null);
    assert.deepEqual(parseOverlays(bad, 0).texts, []);
    assert.equal(parseRemoteAccess({ dvrip: bad, register: bad, ddns: bad, email: bad }).tcpPort, null);
  }
  assert.deepEqual(parseRecordPlan([{ TimeSection: week(0x12) }], [{ Mode: 1 }])[0].modes, ['All the time']);
  assert.deepEqual(parseRecordPlan([{ TimeSection: week(0x12) }], [{ Mode: 0 }])[0].modes, ['Motion', 'Other']);
  assert.equal(parseDisks({ device: [{ Name: '/dev/sdb', State: 'Error', Partitions: [{ Status: 'Error' }] }] })[0].healthy, false);
});

test('service: CP camera settings are read over the recorder\'s session', async () => {
  const session = fakeSession();
  const service = createNvrService({
    cpplus: { acquire: async () => session, registeredSession: () => null, release() {} },
    isup: { enabled: false, playbackReady: async () => false },
  });
  const s = await service.getCameraSettings({ id: 'c0ffee01', vendor: 'cpplus', host: '192.0.2.10' }, 2);
  assert.equal(s.vendor, 'cpplus');
  assert.equal(s.sections.motion.data.enabled, false);
});
