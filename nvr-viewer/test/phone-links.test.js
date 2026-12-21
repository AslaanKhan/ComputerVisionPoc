import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isLocalDirectRequest, phoneLinks } from '../src/web/phone-links.js';

const IFACES = Object.freeze({
  'Loopback Pseudo-Interface 1': [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
  'vEthernet (WSL (Hyper-V firewall))': [{ family: 'IPv4', address: '172.20.48.1', internal: false }],
  'VirtualBox Host-Only Network': [{ family: 'IPv4', address: '192.168.56.1', internal: false }],
  'VMware Network Adapter VMnet8': [{ family: 'IPv4', address: '192.168.80.1', internal: false }],
  docker0: [{ family: 'IPv4', address: '172.17.0.1', internal: false }],
  zz_unknown: [{ family: 'IPv4', address: '10.9.9.9', internal: false }],
  'Wi-Fi': [
    { family: 'IPv4', address: '192.168.1.5', internal: false },
    { family: 'IPv6', address: 'fe80::1', internal: false },
  ],
  public: [{ family: 'IPv4', address: '203.0.113.9', internal: false }],
  eth0: [{ family: 4, address: '10.0.0.7', internal: false }],
});
const ON = Object.freeze({ interfaces: IFACES, host: '0.0.0.0', port: 8795, enabled: true });

test('phone addresses are off unless NVR_APP_PHONE_LINKS=1 turned them on', () => {
  assert.deepEqual(phoneLinks({ ...ON, enabled: false }), []);
  assert.deepEqual(phoneLinks({ ...ON, enabled: undefined }), []);
});

test('an app that only listens on this computer offers no phone address', () => {
  for (const host of ['127.0.0.1', 'localhost', '::1']) assert.deepEqual(phoneLinks({ ...ON, host }), [], host);
});

test('turned on and listening on every interface: real adapters first, virtual ones left out', () => {
  // Act
  const links = phoneLinks(ON);

  // Assert: Node does not report gateways, so physical-looking names (Wi-Fi, eth…) come first.
  assert.deepEqual(links, ['http://192.168.1.5:8795/', 'http://10.0.0.7:8795/', 'http://10.9.9.9:8795/']);
});

test('none behind a reverse proxy (base path or allowed host names set): that is not the address to share', () => {
  assert.deepEqual(phoneLinks({ ...ON, basePath: '/nvr' }), []);
  assert.deepEqual(phoneLinks({ ...ON, allowedHosts: ['test8.logimeter.com'] }), []);
});

test('an app bound to one private address offers just that one', () => {
  assert.deepEqual(phoneLinks({ ...ON, host: '192.168.1.5', port: 80 }), ['http://192.168.1.5:80/']);
  assert.deepEqual(phoneLinks({ ...ON, host: '203.0.113.9', port: 80 }), []);
});

test("inside a container (Docker or Podman) the addresses are the container's own, so none is offered", () => {
  assert.deepEqual(phoneLinks({ ...ON, inContainer: true }), []);
});

test('bad input gives no addresses rather than throwing', () => {
  assert.deepEqual(phoneLinks({ ...ON, interfaces: null }), []);
  assert.deepEqual(phoneLinks({ ...ON, port: 0 }), []);
});

test('isLocalDirectRequest: only a request to a loopback Host with no proxy headers', () => {
  assert.equal(isLocalDirectRequest({ host: '127.0.0.1:8795' }), true);
  assert.equal(isLocalDirectRequest({ host: 'localhost' }), true);
  assert.equal(isLocalDirectRequest({ host: '[::1]:8795' }), true);
  assert.equal(isLocalDirectRequest({ host: '192.168.1.5:8795' }), false);
  assert.equal(isLocalDirectRequest({ host: 'test8.logimeter.com' }), false);
  assert.equal(isLocalDirectRequest({ host: '127.0.0.1:8787', 'x-forwarded-for': '1.2.3.4' }), false);
  assert.equal(isLocalDirectRequest({ host: '127.0.0.1:8787', 'x-forwarded-proto': 'https' }), false);
  assert.equal(isLocalDirectRequest({ host: '127.0.0.1:8787', 'x-forwarded-host': 'test8.logimeter.com' }), false);
  assert.equal(isLocalDirectRequest({}), false);
  assert.equal(isLocalDirectRequest(undefined), false);
});

/** Calls the /api/status route directly, with the given request headers. */
async function statusOf(opts, headers = { host: '127.0.0.1:8795' }) {
  const { buildRoutes } = await import('../src/web/routes.js');
  const media = { status: () => ({ running: false, reason: '', url: '' }) };
  const store = { get: () => null, list: () => [] };
  const route = buildRoutes({ store, service: {}, media, ...opts }).find((r) => r.pattern.test('/api/status'));
  let sent = '';
  const res = { writeHead() {}, setHeader() {}, end(body) { sent = body; } };
  await route.handler({ res, req: { headers }, url: new URL('http://x/api/status'), params: {} });
  return JSON.parse(sent).data;
}

test('/api/status works the addresses out per request, and shows them only to a local direct page', async () => {
  // Arrange
  let asked = 0;
  const list = () => { asked += 1; return ['http://192.168.1.5:8795/']; };

  // Act
  const local = await statusOf({ phoneLinks: list });
  const again = await statusOf({ phoneLinks: list });
  const proxied = await statusOf({ phoneLinks: list }, { host: '127.0.0.1:8787', 'x-forwarded-proto': 'https' });
  const remote = await statusOf({ phoneLinks: list }, { host: '192.168.1.5:8795' });
  const none = await statusOf({});

  // Assert
  assert.deepEqual(local.phoneLinks, ['http://192.168.1.5:8795/']);
  assert.deepEqual(again.phoneLinks, ['http://192.168.1.5:8795/']);
  assert.equal(asked, 2, 'worked out for each local request, never for the others');
  assert.deepEqual(proxied.phoneLinks, []);
  assert.deepEqual(remote.phoneLinks, []);
  assert.deepEqual(none.phoneLinks, []);
});
