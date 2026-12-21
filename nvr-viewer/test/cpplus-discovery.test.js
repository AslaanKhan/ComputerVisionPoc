import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { devicesIn, normalizeDevice, normalizeResults, searchLanRaw } from '../src/drivers/cpplus-discovery.js';

/** Fake recorder session: answers discovery calls and pushes `pushes` once the search starts. */
function fakeSession(pushes, { failStart = false } = {}) {
  const session = new EventEmitter();
  session.calls = [];
  session.rpc = async (method, params, extra = {}) => {
    session.calls.push({ method, params, object: extra.object });
    if (method === 'deviceDiscovery.factory.instance') return { result: 4242 };
    if (method === 'deviceDiscovery.start') {
      if (failStart) return { result: false, error: { code: 1, message: 'busy' } };
      setTimeout(() => pushes.forEach((p) => session.emit('notify', p)), 5);
    }
    return { result: true };
  };
  return session;
}

test('searchLanRaw runs instance -> attach -> start, collects pushes, then cleans up', async () => {
  const session = fakeSession([
    { method: 'client.notifyDeviceInfo', params: { deviceInfo: [{ IPv4Address: { IPAddress: '192.168.1.64' } }] } },
    { method: 'client.notifyOtherThing', params: { x: 1 } },
    { method: 'client.notifyDeviceInfo', params: { deviceInfo: { IPAddress: '192.168.1.65' } } },
  ]);
  const raw = await searchLanRaw(session, { seconds: 0.05 });
  assert.equal(raw.length, 2);
  assert.deepEqual(session.calls.map((c) => c.method), [
    'deviceDiscovery.factory.instance', 'deviceDiscovery.attach', 'deviceDiscovery.start',
    'deviceDiscovery.stop', 'deviceDiscovery.detach', 'deviceDiscovery.destroy',
  ]);
  assert.ok(session.calls.slice(1).every((c) => c.object === 4242));
  assert.deepEqual(session.calls[1].params, { proc: 4242 });
  assert.equal(session.listenerCount('notify'), 0);
});

test('searchLanRaw cleans up and reports when the recorder refuses to start', async () => {
  const session = fakeSession([], { failStart: true });
  await assert.rejects(searchLanRaw(session, { seconds: 0.01 }), /deviceDiscovery\.start was rejected: busy/);
  assert.ok(session.calls.some((c) => c.method === 'deviceDiscovery.destroy'));
  assert.equal(session.listenerCount('notify'), 0);
});

test('only one search runs per session at a time', async () => {
  const session = fakeSession([]);
  const first = searchLanRaw(session, { seconds: 0.05 });
  await assert.rejects(searchLanRaw(session, { seconds: 0.01 }), /already running/);
  await first;
  await searchLanRaw(session, { seconds: 0.01 }); // free again afterwards
});

test('devicesIn finds entries under the usual keys', () => {
  assert.equal(devicesIn({ deviceInfo: [{ a: 1 }, { b: 2 }] }).length, 2);
  assert.equal(devicesIn({ DeviceInfo: { a: 1 } }).length, 1);
  assert.equal(devicesIn([{ a: 1 }, null]).length, 1);
  assert.deepEqual(devicesIn(null), []);
});

test('normalizeDevice maps nested and flat layouts and picks a protocol', () => {
  const dahua = normalizeDevice({ mac: 'D4-E8-53-9A-9D-AD', deviceInfo: { IPv4Address: { IPAddress: '192.168.1.29' }, Port: 37777, HttpPort: 80, DeviceType: 'IPC-HFW1230S', Vendor: 'Private', DeviceClass: 'IPC', SerialNo: 'ABC' } });
  assert.equal(dahua.address, '192.168.1.29');
  assert.equal(dahua.mac, 'd4:e8:53:9a:9d:ad');
  assert.equal(dahua.protocol, 'CPPLUS');
  assert.equal(dahua.port, 37777);
  assert.equal(dahua.isRecorder, false);
  const onvif = normalizeDevice({ IPAddress: '192.168.1.30', Vendor: 'Hikvision', DeviceType: 'DS-2CD1323G0E-I' });
  assert.equal(onvif.protocol, 'Onvif');
  assert.equal(onvif.port, null);
  assert.equal(normalizeDevice({ IPAddress: '192.168.1.2', DeviceClass: 'NVR' }).isRecorder, true);
  assert.equal(normalizeDevice({ IPAddress: '0.0.0.0' }), null);
  assert.equal(normalizeDevice({ Name: 'no address' }), null);
});

test('normalizeResults de-duplicates by MAC and sorts by address numerically', () => {
  const list = normalizeResults([
    { IPAddress: '192.168.1.100', Mac: 'aa:aa' },
    { IPAddress: '192.168.1.9', Mac: 'bb:bb' },
    { IPAddress: '192.168.1.100', Mac: 'aa:aa' },
    { IPAddress: 'bad' },
  ]);
  assert.deepEqual(list.map((d) => d.address), ['192.168.1.9', '192.168.1.100']);
});

// Captured from a CP-UNR-4K2041-V4 (fw 1.00.14.00.R) during a real search.
const REAL_NVR_ENTRY = {
  AbroadInfo: 'Oversea', DeviceClass: 'NVR', DeviceID: '', DeviceType: 'CP-UNR-4K2041-V4', Find: 'B', FindVersion: 1, HttpPort: 80,
  IPv4Address: { DefaultGateway: '192.168.1.1', DhcpEnable: false, IPAddress: '192.168.1.5', SubnetMask: '255.255.255.0' },
  Mac: 'f8:20:97:ad:cc:d3', MachineName: 'NVR', Manufacturer: 'CPPLUS', Port: 25001, Protocol: 'CPPLUS',
  SerialNo: 'TESTSERIAL', Vendor: 'CPPLUS', Version: '1.00.14.00.R',
};

test('a real recorder search entry maps correctly', () => {
  const [entry] = devicesIn({ SID: 513, deviceInfo: [REAL_NVR_ENTRY] });
  const d = normalizeDevice(entry);
  assert.equal(d.address, '192.168.1.5');
  assert.equal(d.vendor, 'CPPLUS');
  assert.equal(d.protocol, 'CPPLUS');
  assert.equal(d.port, 25001);
  assert.equal(d.name, 'NVR');
  assert.equal(d.isRecorder, true);
});

test('a sparse duplicate report does not wipe a full one', () => {
  const sparse = { IPv4Address: { IPAddress: '192.168.1.5' }, Mac: 'f8:20:97:ad:cc:d3', Port: 25001 };
  for (const order of [[REAL_NVR_ENTRY, sparse], [sparse, REAL_NVR_ENTRY]]) {
    const [d] = normalizeResults(order);
    assert.equal(d.vendor, 'CPPLUS');
    assert.equal(d.protocol, 'CPPLUS');
    assert.equal(d.model, 'CP-UNR-4K2041-V4');
    assert.equal(d.isRecorder, true);
  }
});
