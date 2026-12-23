import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IsapiError } from '../src/isapi/client.js';
import {
  DEVICE_KIND, MAX_OWN_INPUTS, deviceKindOf, inputCountFrom, looksLikeCamera, withDeviceKind,
} from '../src/drivers/device-kind.js';
import { isUnsupportedRpc, listOwnInputs } from '../src/drivers/cpplus-own-inputs.js';
import { cpplusDriver } from '../src/drivers/cpplus.js';
import { describeRecorder } from '../src/detect/auto.js';

const METHOD_NOT_FOUND = Object.freeze({ code: 268894210, message: 'Method not found' });

/**
 * A fake private-protocol session. `replies[method]` is a reply message, a function of params,
 * or an Error to reject with; unknown methods get an RPC error reply. Records every call.
 */
function fakeSession(replies) {
  const calls = [];
  return {
    calls,
    rpc: async (method, params) => {
      calls.push(method);
      const reply = replies[method];
      if (reply instanceof Error) throw reply;
      if (typeof reply === 'function') return reply(params);
      return reply ?? { error: METHOD_NOT_FOUND };
    },
  };
}

const RECORDER_REPLIES = Object.freeze({
  'configManager.getConfig': (p) => ({ params: { table: p.name === 'ChannelTitle' ? [{ Name: 'Gate' }, { Name: 'Shop' }, { Name: '' }] : [{}, {}, {}] } }),
  'LogicDeviceManager.getCameraState': { params: { states: [{ channel: 0, connectionState: 'Connected' }, { channel: 1, connectionState: 'Empty' }, { channel: 2, connectionState: 'Unconnect' }] } },
});

test('device kind: Hikvision, Dahua and CP Plus cameras are cameras; recorders and unclear devices are recorders', () => {
  // Arrange
  const cameras = [
    { deviceType: 'IPCamera', model: 'DS-2CD2143G2-I' }, { deviceType: 'IPDome', model: '' },
    { deviceType: '', model: 'DH-IPC-HDW2431TP-AS-S2' }, { deviceType: '', model: 'IPC-HFW1230S' },
    { deviceType: '', model: 'CP-UNC-TA21PL3-0360' }, { deviceType: '', model: 'SD49225XA-HNR' },
  ];
  const recorders = [
    { deviceType: 'NVR', model: 'DS-7608NI' }, { deviceType: 'DVR', model: '' }, { deviceType: '', model: 'CP-UNR-4K2082-V2' },
    { deviceType: '', model: 'CP-UVR-0801E1' }, { deviceType: '', model: 'XVR5104' }, { deviceType: '', model: '' },
    { deviceType: 'IPCamera', model: 'DS-7608NI' }, // a recorder word always wins
  ];

  // Act + Assert
  for (const info of cameras) assert.equal(deviceKindOf(info), DEVICE_KIND.CAMERA, JSON.stringify(info));
  for (const info of recorders) assert.equal(deviceKindOf(info), DEVICE_KIND.RECORDER, JSON.stringify(info));
  assert.equal(deviceKindOf(null), DEVICE_KIND.RECORDER);
  assert.equal(looksLikeCamera({ model: 'PT-NR3A32-M8' }), false);
});

test('withDeviceKind adds the kind without changing the original info', () => {
  // Arrange
  const info = Object.freeze({ deviceName: 'Front', deviceType: 'IPCamera', model: 'DS-2CD2143G2-I' });

  // Act
  const result = withDeviceKind(info);

  // Assert
  assert.deepEqual({ ...result }, { ...info, deviceKind: 'camera' });
  assert.equal(info.deviceKind, undefined);
  assert.equal(withDeviceKind(null), null);
});

test('inputCountFrom reads loosely shaped counts and caps them', () => {
  assert.equal(inputCountFrom({ result: '1' }), 1);
  assert.equal(inputCountFrom({ 'table.MaxVideoInputChannels': '2' }), 2);
  assert.equal(inputCountFrom({ definition: { VideoInChannels: 4 } }), 4);
  assert.equal(inputCountFrom({ channels: 999 }), MAX_OWN_INPUTS);
  assert.equal(inputCountFrom(3), 3);
  assert.equal(inputCountFrom({ MaxRemoteInputChannels: 16 }), null, 'recorder IP channels are not own inputs');
  assert.equal(inputCountFrom({ result: 0 }), null);
  assert.equal(inputCountFrom(null), null);
});

test('isUnsupportedRpc recognises "method not found" but not other refusals', () => {
  assert.equal(isUnsupportedRpc(METHOD_NOT_FOUND), true);
  assert.equal(isUnsupportedRpc({ code: -32601 }), true);
  assert.equal(isUnsupportedRpc({ code: 1, message: 'Interface not supported' }), true);
  assert.equal(isUnsupportedRpc({ code: 268632064, message: 'denied' }), false);
  assert.equal(isUnsupportedRpc(null), false);
});

test('cpplus recorder: the camera list is unchanged and asks only for titles and sound settings', async () => {
  // Arrange
  const session = fakeSession(RECORDER_REPLIES);

  // Act
  const cameras = await cpplusDriver.listCameras(session);

  // Assert
  assert.deepEqual(cameras.map((c) => [c.cameraNo, c.name, c.online]), [[1, 'Gate', true], [3, 'Camera 3', false]]);
  assert.deepEqual(session.calls, ['configManager.getConfig', 'LogicDeviceManager.getCameraState', 'configManager.getConfig', 'configManager.getConfig']);
});

test('cpplus recorder: a refused or timed-out camera-state call keeps the recorder path', async () => {
  // Arrange
  const refused = fakeSession({
    ...RECORDER_REPLIES,
    'LogicDeviceManager.getCameraState': { error: { code: 268632064, message: 'denied' } },
    'magicBox.getDeviceType': { params: { type: 'CP-UNR-4K2082-V2' } },
  });
  const timedOut = fakeSession({ ...RECORDER_REPLIES, 'LogicDeviceManager.getCameraState': new IsapiError('TIMEOUT') });
  const notFoundOnRecorder = fakeSession({
    ...RECORDER_REPLIES,
    'LogicDeviceManager.getCameraState': { error: METHOD_NOT_FOUND },
    'magicBox.getDeviceType': { params: { type: 'CP-UNR-4K2082-V2' } },
  });

  // Act
  const lists = [await cpplusDriver.listCameras(refused), await cpplusDriver.listCameras(timedOut),
    await cpplusDriver.listCameras(notFoundOnRecorder)];

  // Assert: no states -> every channel of RemoteChannel, as before
  for (const list of lists) assert.deepEqual(list.map((c) => [c.cameraNo, c.online]), [[1, null], [2, null], [3, null]]);
  assert.ok(!timedOut.calls.includes('magicBox.getDeviceType'), 'a timeout never triggers the camera check');
  assert.ok(!notFoundOnRecorder.calls.includes('devVideoInput.getCollect'), 'a recorder model never lists own inputs');
});

test('cpplus recorder: one that stops answering while its cameras are listed fails the list (no made-up names or cameras)', async () => {
  const lostAt = (name) => fakeSession({
    ...RECORDER_REPLIES,
    'configManager.getConfig': (p) => {
      if (p.name === name) throw new IsapiError('TIMEOUT');
      return RECORDER_REPLIES['configManager.getConfig'](p);
    },
  });
  for (const name of ['RemoteChannel', 'ChannelTitle']) {
    await assert.rejects(cpplusDriver.listCameras(lostAt(name)), (err) => err.code === 'TIMEOUT', name);
  }
});

test('cpplus camera: "method not found" on the camera list falls back to its own inputs', async () => {
  // Arrange
  const session = fakeSession({
    'magicBox.getDeviceType': { params: { type: 'CP-UNC-TA21PL3' } },
    'devVideoInput.getCollect': { result: true, params: { channels: 2 } },
    'configManager.getConfig': (p) => (p.name === 'ChannelTitle' ? { params: { table: [{ Name: 'Porch' }] } } : { error: METHOD_NOT_FOUND }),
  });

  // Act
  const cameras = await cpplusDriver.listCameras(session);

  // Assert
  assert.deepEqual(cameras.map((c) => [c.cameraNo, c.name, c.online, c.main.id, c.sub.id]),
    [[1, 'Porch', true, '101', '102'], [2, 'Camera 2', true, '201', '202']]);
  assert.equal(cpplusDriver.rtspPath(cameras[0].main.id), '/cam/realmonitor?channel=1&subtype=0');
});

test('cpplus camera: when nothing else can be read it degrades to one camera, never an error', async () => {
  // Arrange: every call except the camera-state rejection fails outright
  const session = fakeSession({
    'configManager.getConfig': new IsapiError('TIMEOUT'),
    'magicBox.getDeviceType': new IsapiError('TIMEOUT'),
    'magicBox.getMachineName': { params: { name: 'Yard cam' } },
  });

  // Act
  const cameras = await listOwnInputs(session);
  const listed = await cpplusDriver.listCameras(session);

  // Assert
  assert.deepEqual(cameras.map((c) => [c.cameraNo, c.name, c.online]), [[1, 'Yard cam', true]]);
  assert.deepEqual(listed.map((c) => c.cameraNo), [1]);
});

test('cpplus device info reports the kind', async () => {
  const camera = await cpplusDriver.testConnection(fakeSession({ 'magicBox.getDeviceType': { params: { type: 'DH-IPC-HFW2431S' } } }));
  const recorder = await cpplusDriver.testConnection(fakeSession({ 'magicBox.getDeviceType': { params: { type: 'CP-UNR-4K2082-V2' } } }));
  assert.equal(camera.deviceKind, 'camera');
  assert.equal(recorder.deviceKind, 'recorder');
  assert.equal(recorder.deviceType, 'NVR', 'existing fields unchanged');
});

test('describeRecorder reports deviceKind and a plain kind label, recorder when unclear', () => {
  const camera = describeRecorder({ deviceName: 'Gate', model: 'X', deviceKind: 'camera' }, 'hikvision', 1);
  const unclear = describeRecorder({ deviceName: '', model: '' }, 'dahua', null);
  assert.equal(camera.deviceKind, 'camera');
  assert.equal(camera.kindLabel, 'camera');
  assert.equal(unclear.deviceKind, 'recorder');
  assert.equal(unclear.kindLabel, 'recorder');
  assert.equal(unclear.deviceName, null);
});
