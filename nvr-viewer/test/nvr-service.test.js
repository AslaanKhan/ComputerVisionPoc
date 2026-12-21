import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IsapiError } from '../src/isapi/client.js';
import { createNvrService } from '../src/nvr-service.js';

const NVR = Object.freeze({ id: '0a1b2c3d', updatedAt: 't1', host: 'h', httpPort: 80, rtspPort: 554, username: 'u', password: 'p', vendor: 'hikvision' });

/** A fake client answering each path with a Buffer or by throwing the given error code. */
const serviceWith = (answers) => {
  const asked = [];
  const answer = (path, opts) => {
    asked.push({ path, opts });
    const found = answers[path];
    if (found === undefined) throw new IsapiError('NOT_FOUND');
    if (typeof found === 'string' && /^[A-Z_]+$/.test(found)) throw new IsapiError(found); // an error code
    return { body: Buffer.isBuffer(found) ? found : Buffer.from(found) };
  };
  const client = { get: async (path, opts) => answer(path, opts), postJson: async (path) => answer(path) };
  // Port checks and the brand guess are stubbed: the web port is open, the private-protocol port closed.
  const service = createNvrService({
    clientFactory: () => client, probe: async (host, port) => port !== 25001, fingerprint: async () => null,
  });
  return { service, asked };
};

test('snapshot falls back to the StreamingProxy path when the first is refused', async () => {
  const jpeg = Buffer.from([0xff, 0xd8]);
  const { service, asked } = serviceWith({
    '/ISAPI/Streaming/channels/101/picture': 'FORBIDDEN',
    '/ISAPI/ContentMgmt/StreamingProxy/channels/101/picture': jpeg,
  });
  const signal = new AbortController().signal;
  assert.equal(await service.getSnapshot(NVR, '101', { signal }), jpeg);
  assert.equal(asked.length, 2);
  assert.ok(asked.every((a) => a.opts.signal === signal), 'cancellation reaches both requests');
});

test('snapshot does not retry a rejected login or a dead NVR', async () => {
  for (const code of ['AUTH_FAILED', 'UNREACHABLE', 'CANCELLED']) {
    const { service, asked } = serviceWith({ '/ISAPI/Streaming/channels/101/picture': code });
    await assert.rejects(service.getSnapshot(NVR, '101'), (err) => err.code === code);
    assert.equal(asked.length, 1, code);
  }
});

test('snapshot rejects bad stream ids before contacting the NVR', async () => {
  const { service, asked } = serviceWith({});
  await assert.rejects(service.getSnapshot(NVR, '1; rm'), (err) => err.code === 'NOT_FOUND');
  assert.equal(asked.length, 0);
});

test('auto-detects a Dahua / CP Plus recorder after the Hikvision API is missing', async () => {
  const { service, asked } = serviceWith({
    '/cgi-bin/magicBox.cgi?action=getSystemInfo': 'deviceType=CP-UNR-4K2082-V2\r\nserialNumber=ABC123\r\n',
    '/cgi-bin/magicBox.cgi?action=getSoftwareVersion': 'version=4.001.0000000.1.R,build:2021-03-05\r\n',
  });
  const info = await service.testConnection({ ...NVR, vendor: 'auto' });
  assert.equal(info.vendor, 'dahua');
  assert.equal(info.model, 'CP-UNR-4K2082-V2');
  assert.equal(info.firmwareVersion, '4.001.0000000.1.R');
  assert.equal(asked[0].path, '/ISAPI/System/deviceInfo', 'Hikvision is tried first');
});

test('auto-detection stops at a rejected password instead of trying the next API', async () => {
  const { service, asked } = serviceWith({ '/ISAPI/System/deviceInfo': 'AUTH_FAILED' });
  await assert.rejects(service.testConnection({ ...NVR, vendor: 'auto' }), (err) => err.code === 'AUTH_FAILED');
  assert.equal(asked.length, 1);
});

test('auto-detection explains when neither API answers', async () => {
  const { service } = serviceWith({});
  await assert.rejects(service.testConnection({ ...NVR, vendor: 'auto' }),
    (err) => err.code === 'NOT_FOUND' && /doesn't look like a recorder or camera this app supports/.test(err.message));
});

test('a detected brand is remembered and decides the RTSP path', async () => {
  const { service, asked } = serviceWith({
    '/cgi-bin/magicBox.cgi?action=getSystemInfo': 'deviceType=NVR\r\nserialNumber=1\r\n',
    '/cgi-bin/snapshot.cgi?channel=2': Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
  });
  const auto = { ...NVR, vendor: 'auto' };
  await service.getSnapshot(auto, '201');
  const before = asked.length;
  const address = await service.streamAddress(auto, '202');
  assert.equal(asked.length, before, 'no second detection');
  assert.equal(address.path, '/cam/realmonitor?channel=2&subtype=1');
  assert.equal(address.url, 'rtsp://u:p@h:554/cam/realmonitor?channel=2&subtype=1');
});

test('a snapshot that is not a JPEG is reported, not shown as a broken image', async () => {
  const { service } = serviceWith({
    '/ISAPI/Streaming/channels/101/picture': Buffer.from('<ResponseStatus/>'),
    '/ISAPI/ContentMgmt/StreamingProxy/channels/101/picture': Buffer.from('Error'),
  });
  await assert.rejects(service.getSnapshot(NVR, '101'), (err) => err.code === 'BAD_RESPONSE');
});

test('overview leaves out parts the NVR does not offer, but not a failed login', async () => {
  const partial = serviceWith({ '/ISAPI/System/deviceInfo': Buffer.from('<DeviceInfo><model>X1</model></DeviceInfo>') });
  const overview = await partial.service.getOverview(NVR);
  assert.equal(overview.device.model, 'X1');
  assert.equal(overview.disks, null);
  assert.equal(overview.time, null);

  const locked = serviceWith({ '/ISAPI/System/deviceInfo': 'AUTH_FAILED' });
  await assert.rejects(locked.service.getOverview(NVR), (err) => err.code === 'AUTH_FAILED');
});

test('unreadable XML is BAD_RESPONSE and hard errors are not hidden in camera listing', async () => {
  const garbage = serviceWith({ '/ISAPI/System/deviceInfo': Buffer.from('<html>login</html>') });
  await assert.rejects(garbage.service.testConnection(NVR), (err) => err.code === 'BAD_RESPONSE');

  const locked = serviceWith({ '/ISAPI/ContentMgmt/InputProxy/channels': 'AUTH_FAILED' });
  await assert.rejects(locked.service.listCameras(NVR), (err) => err.code === 'AUTH_FAILED');
  assert.equal(locked.asked.length, 1, 'stops at the first hard error');
});

test('health check asks the NVR one cheap question per platform', async () => {
  const hik = serviceWith({ '/ISAPI/System/deviceInfo': '<DeviceInfo/>' });
  await hik.service.checkHealth(NVR);
  assert.deepEqual(hik.asked.map((a) => a.path), ['/ISAPI/System/deviceInfo']);

  const dahua = serviceWith({ '/cgi-bin/magicBox.cgi?action=getSystemInfo': 'deviceType=X\r\n' });
  await dahua.service.checkHealth({ ...NVR, vendor: 'dahua' });
  assert.deepEqual(dahua.asked.map((a) => a.path), ['/cgi-bin/magicBox.cgi?action=getSystemInfo']);
});

test('health check passes a dead NVR or a rejected login through as its error', async () => {
  for (const code of ['UNREACHABLE', 'TIMEOUT', 'AUTH_FAILED']) {
    const { service } = serviceWith({ '/ISAPI/System/deviceInfo': code });
    await assert.rejects(service.checkHealth(NVR), (err) => err.code === code);
  }
});
