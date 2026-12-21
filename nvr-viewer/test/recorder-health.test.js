// Recorder health and camera settings, read only: Hikvision ISAPI GETs (fixtures from the public
// ISAPI docs), CP Plus from proven reads, the service and the routes. Fakes only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  flag, parseDeviceStatus, parseImageChannel, parseMotionDetection, parseNetworkInterfaces, parseOverlays,
  parseRecordTracks, parseUsers, parseWorkingStatus,
} from '../src/isapi/health-parsers.js';
import { NOT_AVAILABLE, readHikvisionCameraSettings, readHikvisionHealth, readSections } from '../src/drivers/hikvision-health.js';
import { clockNow, COMING_AFTER_CAPTURE, readCpplusHealth } from '../src/drivers/cpplus-health.js';
import { createNvrService } from '../src/nvr-service.js';
import { IsapiError } from '../src/isapi/client.js';
import { createApp } from '../src/app.js';
import { createStore } from '../src/store.js';
import { CONFIG } from '../src/config.js';
import * as fx from './helpers/health-fixtures.js';

test('working status: recording and online per camera; unreadable channels are dropped', () => {
  const { channels } = parseWorkingStatus(fx.WORKING_STATUS_XML);
  assert.deepEqual(channels, [
    { cameraNo: 1, recording: true, online: true, bitrateKbps: 1024 },
    { cameraNo: 2, recording: false, online: false, bitrateKbps: null },
  ]);
  assert.equal(flag('maybe'), null);
  assert.throws(() => parseWorkingStatus('<Other/>'), /WorkingStatus/);
});

test('device status: CPU, memory, uptime and every temperature it names', () => {
  const s = parseDeviceStatus(fx.DEVICE_STATUS_XML);
  assert.equal(s.cpuPercent, 23);
  assert.equal(s.uptimeSecs, 86400);
  assert.equal(s.memoryUsedMb, 512.5);
  assert.deepEqual(s.temperatures, [{ name: 'Temperature deviceTemperature', celsius: 48 }]);
  assert.deepEqual(parseDeviceStatus('<DeviceStatus><deviceUpTime>5</deviceUpTime></DeviceStatus>').temperatures, []);
});

test('record schedules: main-stream tracks only, modes in words', () => {
  const tracks = parseRecordTracks(fx.TRACKS_XML);
  assert.deepEqual(tracks.map((t) => [t.cameraNo, t.enabled, t.modes]), [[1, true, ['Continuous', 'Motion']], [2, false, ['Motion or alarm']]]);
  assert.equal(tracks[0].loop, true);
});

test('camera parts: motion, picture, on-screen text', () => {
  assert.deepEqual(parseMotionDetection(fx.MOTION_XML), { enabled: true, sensitivity: 60, regionType: 'grid' });
  assert.deepEqual(parseImageChannel(fx.IMAGE_XML), { brightness: 50, contrast: 48, saturation: 50, dayNight: 'auto', wdr: 'close', backlight: false });
  assert.deepEqual(parseOverlays(fx.OVERLAYS_XML), { channelName: false, dateTime: true, dateStyle: 'YYYY-MM-DD', timeStyle: '24hour', texts: ['Gate'] });
});

test('users: names and levels only, never a password', () => {
  const users = parseUsers(fx.USERS_XML);
  assert.deepEqual(users, [{ id: '1', name: 'admin', level: 'Administrator' }, { id: '2', name: 'viewer', level: 'Viewer' }]);
  assert.equal(JSON.stringify(users).includes('NeverShowMe'), false);
});

test('network ports: address, gateway, DNS and link', () => {
  const [nic] = parseNetworkInterfaces(fx.NETWORK_XML);
  assert.deepEqual(nic, {
    id: '1', addressing: 'static', ip: '192.0.2.64', mask: '255.255.255.0', gateway: '192.0.2.1', dns: ['192.0.2.53'],
    mac: '00:00:5e:00:53:01', speed: '1000', mtu: 1500,
  });
});

/** A fake ISAPI client: GET only (anything else fails the test), answers by path. */
function fakeClient(answers) {
  const gets = [];
  return {
    gets,
    get: async (p) => {
      gets.push(p);
      const answer = answers[p];
      if (answer instanceof Error) throw answer;
      if (answer === undefined) throw new IsapiError('NOT_FOUND', undefined, 404);
      return { status: 200, body: answer };
    },
    put: () => { throw new Error('no writes'); },
    postXml: () => { throw new Error('no writes'); },
  };
}

test('HK health: only GETs, every part in turn, missing pages say so', async () => {
  const client = fakeClient({
    '/ISAPI/System/workingstatus': fx.WORKING_STATUS_XML,
    '/ISAPI/ContentMgmt/Storage': fx.STORAGE_XML,
    '/ISAPI/ContentMgmt/record/tracks': fx.TRACKS_XML,
    '/ISAPI/Security/users': new IsapiError('FORBIDDEN', undefined, 403),
    '/ISAPI/System/Network/interfaces': '<garbage>',
  });
  const health = await readHikvisionHealth(client);
  assert.equal(health.vendor, 'hikvision');
  assert.deepEqual(client.gets, ['/ISAPI/System/workingstatus', '/ISAPI/ContentMgmt/Storage', '/ISAPI/System/status',
    '/ISAPI/ContentMgmt/record/tracks', '/ISAPI/Security/users', '/ISAPI/System/Network/interfaces']);
  assert.equal(health.sections.recording.available, true);
  assert.equal(health.sections.disks.data[0].freeBytes, null);
  assert.deepEqual(health.sections.system, { available: false, reason: NOT_AVAILABLE });
  assert.match(health.sections.users.reason, /does not let this user/);
  assert.match(health.sections.network.reason, /form this app does not read/);
});

test('HK health: an unreachable recorder fails at once; one that drops later is not asked again', async () => {
  const down = fakeClient({ '/ISAPI/System/workingstatus': new IsapiError('TIMEOUT') });
  await assert.rejects(readHikvisionHealth(down), (err) => err.code === 'TIMEOUT');
  assert.equal(down.gets.length, 1);
  const drops = fakeClient({ '/ISAPI/System/workingstatus': fx.WORKING_STATUS_XML, '/ISAPI/ContentMgmt/Storage': new IsapiError('UNREACHABLE') });
  const health = await readSections(drops, [
    { name: 'a', path: '/ISAPI/System/workingstatus', parse: parseWorkingStatus },
    { name: 'b', path: '/ISAPI/ContentMgmt/Storage', parse: String },
    { name: 'c', path: '/ISAPI/System/status', parse: String },
  ]);
  assert.equal(drops.gets.length, 2);
  assert.match(health.c.reason, /^Not read: /);
});

test('HK camera settings: that camera\'s motion, picture, text and two streams', async () => {
  const client = fakeClient({
    '/ISAPI/ContentMgmt/StreamingProxy/channels': fx.STREAMS_XML,
    '/ISAPI/System/Video/inputs/channels/3/motionDetection': fx.MOTION_XML,
    '/ISAPI/System/Video/inputs/channels/3/overlays': fx.OVERLAYS_XML,
  });
  const s = await readHikvisionCameraSettings(client, 3);
  assert.equal(s.cameraNo, 3);
  assert.equal(s.sections.encoding.data.main.codec, 'H.265');
  assert.equal(s.sections.encoding.data.sub.width, 640);
  assert.equal(s.sections.motion.data.sensitivity, 60);
  assert.deepEqual(s.sections.image, { available: false, reason: NOT_AVAILABLE });
  assert.equal(s.sections.overlays.data.dateTime, true);
});

test('CP health: camera states and the last day\'s recorder log, the rest after the KVMS capture', async () => {
  // Arrange: a session answering the camera-list reads and the proven log sequence
  const calls = [];
  const session = {
    rpc: async (method, params) => {
      calls.push(method);
      if (method === 'configManager.getConfig') return { result: true, params: { table: params.name === 'RemoteChannel' ? [{}, {}] : [{ Name: 'Gate' }, { Name: 'Yard' }] } };
      if (method === 'LogicDeviceManager.getCameraState') return { result: true, params: { states: [{ channel: 0, connectionState: 'Connected' }, { channel: 1, connectionState: 'Disconnected' }] } };
      if (method === 'log.startFind') return { result: true, params: { token: 1 } };
      if (method === 'log.doSeekFind') {
        return { result: true, params: { items: [{ Time: '2026-12-21 11:37:53', Type: 'Over Temperature', Detail: 'Location:CPU\nTemperature:80.00 ℃\n' }] } };
      }
      if (method === 'log.stopFind') return { result: true };
      throw new Error(`unexpected ${method}`);
    },
  };
  // Act
  const health = await readCpplusHealth(session, { now: new Date(2026, 11, 21, 12, 0, 0) });
  // Assert
  assert.deepEqual(health.sections.cameras.data, [{ cameraNo: 1, name: 'Gate', online: true }, { cameraNo: 2, name: 'Yard', online: false }]);
  assert.equal(health.sections.recorderLog.data.events[0].category, 'temperature');
  assert.match(health.sections.recorderLog.data.events[0].detail, /80\.00 °C/);
  assert.deepEqual(health.sections.disks, { available: false, reason: COMING_AFTER_CAPTURE });
  assert.ok(calls.every((m) => /^(configManager\.getConfig|LogicDeviceManager\.getCameraState|log\.(startFind|doSeekFind|stopFind))$/.test(m)), calls.join());
  assert.equal(clockNow(new Date(2026, 11, 21, 12, 0, 0)), Date.UTC(2026, 11, 21, 12, 0, 0) / 1000);
});

test('service: CP camera settings answer without opening a session', async () => {
  const service = createNvrService({
    cpplus: { acquire: async () => { throw new Error('no session may be opened'); }, registeredSession: () => null, release() {} },
    isup: { enabled: false, playbackReady: async () => false },
  });
  const s = await service.getCameraSettings({ id: 'c0ffee01', vendor: 'cpplus', host: '192.0.2.10' }, 2);
  assert.equal(s.message, COMING_AFTER_CAPTURE);
});

let app; let base; let nvrId; let service;
before(async () => {
  service = {
    getRecorderHealth: async () => ({ vendor: 'hikvision', sections: { system: { available: false, reason: NOT_AVAILABLE } } }),
    getCameraSettings: async (nvr, cameraNo) => ({ vendor: 'hikvision', cameraNo, sections: {} }),
    forget() {},
  };
  const store = await createStore(path.join(await mkdtemp(path.join(tmpdir(), 'nvr-health-')), 'nvrs.json'));
  nvrId = (await store.add({ name: 'Office', vendor: 'hikvision', host: '', registrationId: 'J1', httpPort: 80, rtspPort: 554, useHttps: false, username: '', password: '' })).id;
  app = createApp({ store, service, media: { status: () => ({ running: false }) }, publicDir: CONFIG.publicDir, logger: { info() {}, warn() {}, error() {} } });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.address().port}`;
});
after(async () => { await new Promise((r) => app.close(r)); });

test('routes: recorder health and one camera\'s settings, camera numbers checked', async () => {
  const health = await (await fetch(`${base}/api/nvrs/${nvrId}/recorder-health`)).json();
  assert.equal(health.data.sections.system.reason, NOT_AVAILABLE);
  const camera = await (await fetch(`${base}/api/nvrs/${nvrId}/camera-settings/7`)).json();
  assert.equal(camera.data.cameraNo, 7);
  assert.equal((await fetch(`${base}/api/nvrs/${nvrId}/camera-settings/0`)).status, 400);
  assert.equal((await fetch(`${base}/api/nvrs/ffffffff/recorder-health`)).status, 404);
});
