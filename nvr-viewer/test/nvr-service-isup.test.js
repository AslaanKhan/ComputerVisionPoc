import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IsapiError } from '../src/isapi/client.js';
import { createNvrService } from '../src/nvr-service.js';

const DEVICE_INFO = '<DeviceInfo><deviceName>NVR</deviceName><model>DS-7632NI-K2</model><deviceType>NVR</deviceType></DeviceInfo>';
const REMOTE = Object.freeze({
  id: '1a2b3c4d', updatedAt: 't1', host: '', httpPort: 80, rtspPort: 554, username: 'u', password: 'p',
  vendor: 'hikvision', registrationId: 'J13218363',
});

/** Fake ISUP gateway: one device connected, answering ISAPI paths from `answers`. */
const fakeIsup = ({ connected = ['J13218363'], answers = {} } = {}) => {
  const clientsFor = [];
  return {
    clientsFor,
    gateway: {
      enabled: true,
      isConnected: async (id) => connected.includes(id),
      clientFor: (id) => {
        clientsFor.push(id);
        return {
          get: async (path) => {
            if (!connected.includes(id)) throw new IsapiError('UNREACHABLE');
            if (answers[path] === undefined) throw new IsapiError('NOT_FOUND');
            return { body: Buffer.from(answers[path]) };
          },
        };
      },
      liveSource: (id, streamId) => `ffmpeg:http://gw/live/${id}/${streamId}#input=isup#video=copy`,
    },
  };
};

const noDirect = () => { throw new Error('must not dial a remote recorder directly'); };
const noCpplus = { registeredSession: () => null, acquire: noDirect, openOnce: noDirect, release() {}, dropSession: () => 'session' };

test('a remote Hikvision recorder is reached through the ISUP gateway', async () => {
  const { gateway, clientsFor } = fakeIsup({ answers: { '/ISAPI/System/deviceInfo': DEVICE_INFO } });
  const service = createNvrService({ clientFactory: noDirect, cpplus: noCpplus, isup: gateway });
  await service.checkHealth(REMOTE);
  assert.deepEqual(clientsFor, ['J13218363']);
});

test('"auto" with a Recorder ID finds a Hikvision recorder connected over ISUP', async () => {
  const { gateway } = fakeIsup({ answers: { '/ISAPI/System/deviceInfo': DEVICE_INFO } });
  const service = createNvrService({ clientFactory: noDirect, cpplus: noCpplus, isup: gateway });
  const found = await service.testConnection({ ...REMOTE, vendor: 'auto' });
  assert.equal(found.vendor, 'hikvision');
  assert.equal(found.model, 'DS-7632NI-K2');
});

test('"auto" with an unknown Recorder ID says it has not connected yet', async () => {
  const { gateway } = fakeIsup({ connected: [] });
  const service = createNvrService({ clientFactory: noDirect, cpplus: noCpplus, isup: gateway });
  await assert.rejects(service.testConnection({ ...REMOTE, vendor: 'auto' }),
    (err) => err.code === 'UNREACHABLE' && /hasn't connected/.test(err.message));
});

test('a CP Plus Auto Connect recorder still uses its own session', async () => {
  const { gateway, clientsFor } = fakeIsup();
  const session = { ping: true };
  const cpplus = { ...noCpplus, registeredSession: () => session, acquire: async () => session };
  const service = createNvrService({ clientFactory: noDirect, cpplus, isup: gateway });
  assert.equal(service.reconnect({ ...REMOTE, vendor: 'cpplus', registrationId: 'NVR001' }).dropped, 'session');
  await service.streamAddress({ ...REMOTE, vendor: 'cpplus', registrationId: 'NVR001' }, '101').catch(() => {});
  assert.deepEqual(clientsFor, []);
});

test('live video of an ISUP recorder comes from the gateway, without the password', async () => {
  const { gateway } = fakeIsup();
  const service = createNvrService({ clientFactory: noDirect, cpplus: noCpplus, isup: gateway });
  const address = await service.streamAddress(REMOTE, '102');
  assert.equal(address.url, 'ffmpeg:http://gw/live/J13218363/102#input=isup#video=copy');
  assert.ok(!address.path.includes(REMOTE.password));
});

test('without a gateway, recorders with an address work as before', async () => {
  let made = 0;
  const client = { get: async () => ({ body: Buffer.from(DEVICE_INFO) }) };
  const service = createNvrService({ clientFactory: () => { made += 1; return client; }, cpplus: noCpplus });
  await service.checkHealth({ ...REMOTE, registrationId: '', host: '10.0.0.5' });
  assert.equal(made, 1);
});

test('a remote recorder saved as "auto" uses CP Plus Auto Connect when there is no gateway', async () => {
  let acquired = 0;
  const cpplus = { ...noCpplus, acquire: async () => { acquired += 1; return {}; } };
  const service = createNvrService({ clientFactory: noDirect, cpplus });
  await service.checkHealth({ ...REMOTE, vendor: 'auto' }).catch(() => {});
  assert.equal(acquired, 1);
});

test('a remote recorder saved as "auto" goes to the gateway until a CP Plus dials in', async () => {
  const { gateway, clientsFor } = fakeIsup({ answers: { '/ISAPI/System/deviceInfo': DEVICE_INFO } });
  const service = createNvrService({ clientFactory: noDirect, cpplus: noCpplus, isup: gateway });
  await service.checkHealth({ ...REMOTE, vendor: 'auto' });
  assert.deepEqual(clientsFor, ['J13218363']);
});

test('reconnect drops the session of a CP Plus that was saved as "auto"', () => {
  const cpplus = { ...noCpplus, registeredSession: () => ({}), dropSession: () => 'session' };
  const service = createNvrService({ clientFactory: noDirect, cpplus, isup: fakeIsup().gateway });
  assert.equal(service.reconnect({ ...REMOTE, vendor: 'auto', registrationId: 'NVR001' }).dropped, 'session');
});

test('a CP Plus at another site has no direct video address (its RTSP port is not reachable)', async () => {
  const cpplus = { ...noCpplus, registeredSession: () => ({}) };
  const service = createNvrService({ clientFactory: noDirect, cpplus, isup: fakeIsup().gateway });
  assert.equal(await service.streamAddress({ ...REMOTE, vendor: 'cpplus', registrationId: 'NVR001', host: '192.168.1.5' }, '101'), null);
  assert.equal(await service.streamAddress({ ...REMOTE, vendor: 'auto', registrationId: 'NVR001' }, '101'), null);
});

test('a CP Plus on the local network keeps its RTSP address', async () => {
  const service = createNvrService({ clientFactory: noDirect, cpplus: noCpplus, isup: fakeIsup().gateway });
  const address = await service.streamAddress({ ...REMOTE, vendor: 'cpplus', registrationId: '', host: '10.0.0.9' }, '101');
  assert.match(address.url, /^rtsp:\/\//);
});
