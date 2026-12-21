// Single IP cameras (not recorders) added like a recorder, against digest-protected fake
// cameras over real HTTP; recorders are checked to behave exactly as before.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createIsapiClient } from '../src/isapi/client.js';
import { createNvrService } from '../src/nvr-service.js';
import { hikvisionDriver } from '../src/drivers/hikvision.js';
import { startMockNvr, DEFAULT_ROUTES } from './helpers/mock-nvr.js';
import { JPEG_BYTES, STREAMS_XML } from './helpers/fixtures.js';
import * as C from './helpers/camera-fixtures.js';
import * as D from './helpers/dahua-fixtures.js';

const PASSWORD = 'S3cret!pass';
const xml = (body) => ({ type: 'application/xml', body });
const plain = (body) => ({ type: 'text/plain', body });
const jpeg = { type: 'image/jpeg', body: JPEG_BYTES };
const cfg = (name) => `/cgi-bin/configManager.cgi?action=getConfig&name=${name}`;

const HIK_CAMERA_ROUTES = Object.freeze({
  '/ISAPI/System/deviceInfo': xml(C.HIK_CAMERA_INFO_XML),
  '/ISAPI/Streaming/channels': xml(C.HIK_CAMERA_STREAMS_XML),
  '/ISAPI/Streaming/channels/101/picture': jpeg,
});
const DAHUA_CAMERA_ROUTES = Object.freeze({
  '/cgi-bin/magicBox.cgi?action=getSystemInfo': plain(C.DAHUA_CAMERA_SYSTEM_INFO),
  '/cgi-bin/magicBox.cgi?action=getSoftwareVersion': plain(C.DAHUA_CAMERA_VERSION),
  '/cgi-bin/magicBox.cgi?action=getDeviceType': plain(C.DAHUA_CAMERA_DEVICE_TYPE),
  '/cgi-bin/magicBox.cgi?action=getMachineName': plain(C.DAHUA_CAMERA_MACHINE_NAME),
  '/cgi-bin/devVideoInput.cgi?action=getCollect': plain(C.DAHUA_CAMERA_VIDEO_INPUTS),
  [cfg('ChannelTitle')]: plain(C.DAHUA_CAMERA_TITLES),
  [cfg('Encode')]: plain(C.DAHUA_CAMERA_ENCODE),
  '/cgi-bin/snapshot.cgi?channel=1': jpeg,
});
const DAHUA_RECORDER_ROUTES = Object.freeze({
  '/cgi-bin/magicBox.cgi?action=getSystemInfo': plain(D.SYSTEM_INFO),
  '/cgi-bin/magicBox.cgi?action=getSoftwareVersion': plain(D.SOFTWARE_VERSION),
  [cfg('ChannelTitle')]: plain(D.CHANNEL_TITLES),
  [cfg('Encode')]: plain(D.ENCODE),
  [cfg('RemoteDevice')]: plain(D.REMOTE_DEVICES),
  '/cgi-bin/api/LogicDeviceManager/getCameraState': { type: 'application/json', body: D.CAMERA_STATES },
});
/** A Hikvision analog DVR: no InputProxy either, but its type says recorder. */
const HIK_DVR_ROUTES = Object.freeze({
  '/ISAPI/System/deviceInfo': xml('<DeviceInfo><deviceName>Old DVR</deviceName><model>DS-7204HGHI</model><deviceType>DVR</deviceType></DeviceInfo>'),
  '/ISAPI/Streaming/channels': xml(STREAMS_XML),
});

const mocks = {};
before(async () => {
  const entries = await Promise.all(Object.entries({
    hikCamera: HIK_CAMERA_ROUTES, dahuaCamera: DAHUA_CAMERA_ROUTES, hikRecorder: DEFAULT_ROUTES,
    dahuaRecorder: DAHUA_RECORDER_ROUTES, hikDvr: HIK_DVR_ROUTES,
  }).map(async ([name, routes]) => [name, await startMockNvr({ routes })]));
  Object.assign(mocks, Object.fromEntries(entries));
});
after(async () => { await Promise.all(Object.values(mocks).map((m) => m.close())); });

/** Port checks stubbed: the web port is open, the private-protocol port closed. */
const newService = () => createNvrService({ timeoutMs: 2000, probe: async (host, port) => port !== 25001 });
const nvrFor = (mock, vendor, id = 'c0ffee01') => ({
  id, updatedAt: 't1', host: '127.0.0.1', httpPort: mock.port, rtspPort: 554, sdkPort: 25001, useHttps: false,
  vendor, registrationId: '', username: 'admin', password: PASSWORD,
});

test('Hikvision camera: detected as a camera with one video channel, picture and stream', async () => {
  // Arrange
  const service = newService();
  const nvr = nvrFor(mocks.hikCamera, 'hikvision');

  // Act
  const auto = await service.testConnection({ ...nvr, vendor: 'auto' });
  const explicit = await service.testConnection(nvr);
  const cameras = await service.listCameras(nvr);
  const picture = await service.getSnapshot(nvr, cameras[0].main.id);
  const address = await service.streamAddress(nvr, cameras[0].sub.id);

  // Assert
  for (const info of [auto, explicit]) {
    assert.equal(info.vendor, 'hikvision');
    assert.equal(info.deviceKind, 'camera');
    assert.equal(info.deviceName, 'Front Door');
    assert.equal(info.cameraCount, 1);
  }
  assert.deepEqual(cameras.map((c) => [c.cameraNo, c.name, c.online, c.main.id, c.sub.id]), [[1, 'Front Door', true, '101', '102']]);
  assert.equal(cameras[0].main.width, 2688, 'stream details come from the camera');
  assert.deepEqual(picture, JPEG_BYTES);
  assert.equal(address.path, '/Streaming/Channels/102');
  await assert.doesNotReject(service.checkHealth(nvr));
});

test('Dahua camera: auto-detected as a camera with its own input, picture and stream', async () => {
  // Arrange
  const service = newService();
  const nvr = nvrFor(mocks.dahuaCamera, 'dahua');

  // Act
  const auto = await service.testConnection({ ...nvr, vendor: 'auto' });
  const explicit = await service.testConnection(nvr);
  const cameras = await service.listCameras(nvr);
  const picture = await service.getSnapshot(nvr, '101');
  const address = await service.streamAddress(nvr, '102');

  // Assert
  for (const info of [auto, explicit]) {
    assert.equal(info.vendor, 'dahua');
    assert.equal(info.deviceKind, 'camera');
    assert.equal(info.model, 'DH-IPC-HDW2431TP-AS-S2');
    assert.equal(info.deviceName, 'Back Gate Cam', 'its own name, not the recorder-style platform text');
    assert.equal(info.cameraCount, 1);
  }
  assert.deepEqual(cameras.map((c) => [c.cameraNo, c.name, c.online, c.main.id]), [[1, 'Back Gate', true, '101']]);
  assert.equal(cameras[0].main.codec, 'H.265');
  assert.deepEqual(picture, JPEG_BYTES);
  assert.equal(address.path, '/cam/realmonitor?channel=1&subtype=1');
  await assert.doesNotReject(service.checkHealth(nvr));
});

test('a wrong password on a camera is tried once only', async () => {
  // Arrange
  const service = newService();
  const before = mocks.hikCamera.stats.failedLogins;

  // Act + Assert
  await assert.rejects(service.testConnection({ ...nvrFor(mocks.hikCamera, 'auto'), password: 'wrong' }), (err) => err.code === 'AUTH_FAILED');
  assert.ok(mocks.hikCamera.stats.failedLogins - before <= 1);
});

test('recorders are unchanged: kind recorder, same cameras and online states', async () => {
  // Arrange
  const service = newService();
  const hik = nvrFor(mocks.hikRecorder, 'hikvision', 'c0ffee02');
  const dahua = nvrFor(mocks.dahuaRecorder, 'dahua', 'c0ffee03');

  // Act
  const hikInfo = await service.testConnection({ ...hik, vendor: 'auto' });
  const dahuaInfo = await service.testConnection(dahua);
  const hikCameras = await service.listCameras(hik);
  const dahuaCameras = await service.listCameras(dahua);

  // Assert
  assert.equal(hikInfo.deviceKind, 'recorder');
  assert.equal(hikInfo.cameraCount, 3);
  assert.equal(dahuaInfo.deviceKind, 'recorder');
  assert.equal(dahuaInfo.deviceName, null, 'recorder name handling unchanged');
  assert.deepEqual(hikCameras.map((c) => [c.cameraNo, c.name, c.online]), [[1, 'Gate', true], [2, 'Parking', true], [3, 'Camera 03', false]]);
  assert.deepEqual(dahuaCameras.map((c) => [c.cameraNo, c.name, c.online]), [[1, 'Channel1', true], [2, 'Channel2', true], [3, 'Channel3', false]]);
});

test('a Hikvision DVR without IP channels keeps the recorder list (no camera fallback)', async () => {
  // Arrange
  const asked = [];
  const real = createIsapiClient({ host: '127.0.0.1', httpPort: mocks.hikDvr.port, useHttps: false, username: 'admin', password: PASSWORD });
  const client = { get: (path, opts) => { asked.push(path); return real.get(path, opts); } };

  // Act
  const cameras = await hikvisionDriver.listCameras(client);

  // Assert
  assert.deepEqual(cameras.map((c) => [c.cameraNo, c.name, c.online]), [[1, 'Gate', null], [2, 'Parking', null], [3, 'Camera 03', null]]);
  assert.ok(asked.includes('/ISAPI/System/deviceInfo'), 'the kind was checked');
});
