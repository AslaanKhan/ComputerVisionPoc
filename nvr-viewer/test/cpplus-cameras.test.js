import { test } from 'node:test';
import assert from 'node:assert/strict';
import { constants, generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { aesDecrypt, aesEncrypt } from '../src/cpplus/secure.js';
import {
  applyCameraPatch, cameraView, findIssues, readCameraConfigs, unappliedFields, updateCameraConfig,
} from '../src/drivers/cpplus-cameras.js';
import { validateCameraPatch } from '../src/web/validate-camera.js';

const cam = (ch, info = {}, enable = true) => ({
  Channel: 0, DeviceID: `uuid:System_CONFIG_NETCAMERA_INFO_${ch}`, Enable: enable, Type: 'Remote', UniqueChannel: ch,
  DeviceInfo: { Address: `192.168.1.${30 + ch}`, Port: 37777, ProtocolType: 'Onvif', UserName: 'admin', Password: '******', Mac: 'aa-bb', Enable: enable, Name: 'IPC', ...info },
});

test('cameraView never exposes the password and maps channel numbers to 1-based', () => {
  const v = cameraView(cam(0), new Map([[0, 'connected']]));
  assert.equal(v.channel, 1);
  assert.equal(v.online, true);
  assert.equal(v.passwordStored, false);
  assert.ok(!JSON.stringify(v).includes('******'));
  assert.equal(cameraView(cam(1, { Password: 'real' })).passwordStored, true);
  assert.equal(cameraView(cam(2, { Mac: 'ff:ff:ff:ff:ff:ff' })).mac, '');
});

test('findIssues flags link-local, placeholder and duplicate addresses; ignores disabled channels', () => {
  const views = [
    cameraView(cam(0, { Address: '169.254.10.2' })),
    cameraView(cam(1, { Address: '192.168.1.50' })),
    cameraView(cam(2, { Address: '192.168.1.50' })),
    cameraView(cam(3, { Address: '192.168.0.0' }, false)),
  ];
  assert.match(findIssues(views[0], views)[0], /Self-assigned/);
  assert.match(findIssues(views[1], views)[0], /channel 3/);
  assert.deepEqual(findIssues(views[3], views), []);
  const offline = { ...cameraView(cam(4)), online: false };
  assert.match(findIssues(offline, [offline])[0], /cannot reach/);
});

test('applyCameraPatch is immutable and keeps the stored password unless one is typed', () => {
  const original = cam(0);
  const kept = applyCameraPatch(original, { address: '10.0.0.5', password: '' });
  assert.equal(kept.DeviceInfo.Address, '10.0.0.5');
  assert.equal(kept.DeviceInfo.Password, '******');
  assert.equal(original.DeviceInfo.Address, '192.168.1.30');
  const changed = applyCameraPatch(original, { password: 'n3w', enabled: false, protocol: 'CPPLUS' });
  assert.equal(changed.DeviceInfo.Password, 'n3w');
  assert.equal(changed.Enable, false);
  assert.equal(changed.DeviceInfo.Enable, false);
  assert.equal(changed.DeviceInfo.Vendor, 'CPPLUS');
});

test('unappliedFields lists fields the recorder did not take (password is never compared)', () => {
  const view = { enabled: false, address: '192.168.0.0', port: 37777, protocol: 'CPPLUS', username: 'admin' };
  assert.deepEqual(unappliedFields({ address: '192.168.0.250', password: 'x' }, view), ['address']);
  assert.deepEqual(unappliedFields({ address: '192.168.0.0', port: 37777 }, view), []);
  assert.deepEqual(unappliedFields({ address: '1.2.3.4', password: 'x' }, null), ['address']);
});

test('validateCameraPatch accepts good input and rejects bad fields', () => {
  assert.deepEqual(validateCameraPatch({ address: ' 192.168.1.64 ', port: '37777', enabled: true, password: '' }).value,
    { address: '192.168.1.64', port: 37777, enabled: true });
  assert.ok(validateCameraPatch({ address: 'cam-1.local' }).value);
  for (const bad of [{ address: '999.1.1.1' }, { address: 'a b' }, { port: 0 }, { protocol: 'Hikvision' },
    { username: '' }, { username: 'a"b' }, { enabled: 'yes' }, { password: 'x'.repeat(65) }, {}, null]) {
    assert.ok(validateCameraPatch(bad).error, JSON.stringify(bad));
  }
});

// A fake recorder over the encrypted channel: it ignores edits to channels that stay disabled,
// like the real one, and answers every save with failedCode: true.
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 1024 });
const jwk = publicKey.export({ format: 'jwk' });
const hex = (b) => Buffer.from(b, 'base64url').toString('hex');
function fakeRecorder(cameras) {
  let table = cameras;
  const writes = [];
  const session = {
    writes,
    async rpc(method, params) {
      if (method === 'Security.getEncryptInfo') return { result: true, params: { pub: `N:${hex(jwk.n)},E:${hex(jwk.e)}` } };
      if (method === 'LogicDeviceManager.getCameraState') return { result: true, params: { states: table.map((c) => ({ channel: c.UniqueChannel, connectionState: 'Unconnect' })) } };
      const key = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(params.salt, 'hex'));
      const body = JSON.parse(aesDecrypt(key, params.content));
      const seal = (obj) => ({ result: true, params: { content: aesEncrypt(key, JSON.stringify(obj)) } });
      if (method === 'LogicDeviceManager.secGetCameraAll') return seal({ camera: table });
      if (method === 'LogicDeviceManager.secSetCamera') {
        writes.push(body.cameras[0]);
        const next = body.cameras[0];
        if (next.Enable) table = table.map((c) => (c.UniqueChannel === next.UniqueChannel ? next : c));
        return seal(body.cameras.map((c) => ({ UniqueChannel: c.UniqueChannel, failedCode: true })));
      }
      return { error: { code: 1, message: 'unknown' } };
    },
  };
  return session;
}

test('readCameraConfigs drops phantom entries with no DeviceID', async () => {
  const session = fakeRecorder([cam(0), { UniqueChannel: 37, DeviceID: '', DeviceInfo: {} }]);
  const list = await readCameraConfigs(session);
  assert.deepEqual(list.map((c) => c.channel), [1]);
});

test('updateCameraConfig refuses to save when the password is hidden and none was typed', async () => {
  const session = fakeRecorder([cam(0)]);
  await assert.rejects(updateCameraConfig(session, 1, { address: '192.168.1.99' }), /typed again/);
  assert.equal(session.writes.length, 0);
});

test('updateCameraConfig saves an enabled channel and confirms it by reading back', async () => {
  const session = fakeRecorder([cam(0)]);
  const after = await updateCameraConfig(session, 1, { address: '192.168.1.99', password: 'p@ss' });
  assert.equal(after.address, '192.168.1.99');
  assert.equal(session.writes[0].DeviceInfo.Password, 'p@ss');
});

test('updateCameraConfig reports an edit the recorder ignored on a disabled channel', async () => {
  const session = fakeRecorder([cam(3, {}, false)]);
  await assert.rejects(updateCameraConfig(session, 4, { address: '192.168.1.99', password: 'p' }), /did not apply: address.*enabled channels/);
});

test('updateCameraConfig rejects an unknown channel', async () => {
  await assert.rejects(updateCameraConfig(fakeRecorder([cam(0)]), 9, { address: '1.2.3.4', password: 'p' }), /Channel 9 does not exist/);
});

test('updateCameraConfig refuses a protocol CP Plus does not use, before any write', async () => {
  const { updateCameraConfig } = await import('../src/drivers/cpplus-cameras.js');
  const session = { rpc: async () => { throw new Error('must not reach the recorder'); } };
  await assert.rejects(updateCameraConfig(session, 1, { protocol: 'HIKVISION', password: 'x' }), (err) => err.code === 'BAD_REQUEST');
});
