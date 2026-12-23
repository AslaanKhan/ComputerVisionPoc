// Finding recorders on this PC's network: no login is ever sent, and only the person's own network is asked.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalSearch, readPage } from '../src/local-search/index.js';
import { readHikvisionAnswer, readOnvifAnswer } from '../src/local-search/answers.js';
import { networksOf } from '../src/local-search/network.js';
import { installFakeDom } from './helpers/fake-dom.js';

const wifi = (cidr = '192.168.7.35/24') => ({ 'Wi-Fi': [{ family: 'IPv4', internal: false, address: cidr.split('/')[0], cidr }] });
const HIK = '<?xml version="1.0"?><ProbeMatch><DeviceDescription>DS-7732NI-K4</DeviceDescription><HttpPort>8080</HttpPort><IPv4Address>192.168.7.9</IPv4Address><Activated>true</Activated></ProbeMatch>';

test('only this PC\'s own networks, 254 addresses at most, never a virtual machine\'s', () => {
  const [net] = networksOf({ ...wifi('10.1.2.3/16'), 'VMware Network Adapter VMnet8': [{ family: 'IPv4', internal: false, address: '192.168.233.1', cidr: '192.168.233.1/24' }] });
  assert.deepEqual([net.from, net.to, net.hosts.length], ['10.1.2.1', '10.1.2.254', 253]);
  assert.ok(!net.hosts.includes('10.1.2.3'));
  const [small] = networksOf(wifi('192.168.7.70/28'));
  assert.deepEqual([small.from, small.to], ['192.168.7.65', '192.168.7.78']);
  assert.deepEqual(networksOf({ Ethernet: [{ family: 'IPv4', internal: false, address: '203.0.113.9', cidr: '203.0.113.9/24' }] }), [], 'not the internet');
});

test('answers are read, and nonsense is ignored', () => {
  assert.deepEqual(readHikvisionAnswer(Buffer.from(HIK)), { brand: 'hikvision', model: 'DS-7732NI-K4', kind: 'recorder', httpPort: 8080, needsSetup: false });
  assert.equal(readHikvisionAnswer(Buffer.from(HIK.replace('<Activated>true', '<Activated>false'))).needsSetup, true);
  assert.equal(readHikvisionAnswer(Buffer.from('hello')), null);
  assert.equal(readHikvisionAnswer(Buffer.alloc(20_000, 65)), null);
  const onvif = readOnvifAnswer(Buffer.from('<ProbeMatches>onvif://www.onvif.org/name/CP%20PLUS onvif://www.onvif.org/hardware/IPC-B1 <XAddrs>http://192.168.7.20/onvif/device_service</XAddrs></ProbeMatches>'));
  assert.deepEqual(onvif, { brand: 'cpplus', model: 'IPC-B1', kind: 'camera', httpPort: 80 });
  assert.equal(readOnvifAnswer(Buffer.from('<Probe/>')), null);
});

test('the web page is read without a login, also when it moved to https', async () => {
  const asked = [];
  const request = async (r) => {
    asked.push(r);
    if (r.url === 'http://192.168.7.5:80/') return { status: 302, headers: { location: 'https://192.168.7.5:443/' }, body: Buffer.from('') };
    if (r.url === 'https://192.168.7.5:443/') return { status: 200, headers: {}, body: Buffer.from('<title>CPPLUS NVR - Web View</title>') };
    if (r.url.endsWith('/deviceInfo')) return { status: 401, headers: {}, rawHeaders: ['WWW-Authenticate', 'Digest realm="IP Camera(J0471)", nonce="x"'], body: Buffer.from('') };
    return { status: 200, headers: {}, body: Buffer.from('<title></title>') };
  };
  assert.deepEqual(await readPage({ host: '192.168.7.5', port: 80, useHttps: false }, request), { brand: 'cpplus', kind: 'recorder', tag: '', httpPort: 443, useHttps: true });
  assert.deepEqual(await readPage({ host: '192.168.7.9', port: 80, useHttps: false }, request), { brand: 'hikvision', kind: null, tag: 'J0471', httpPort: 80, useHttps: false });
  assert.ok(asked.every((r) => !r.headers && r.method === 'GET'), 'no credentials');
});

test('the parts come together: known ones are marked, other computers left out, two searches share one', async () => {
  const open = { '192.168.7.5': [80, 25001, 554], '192.168.7.9': [8080, 8000, 554], '192.168.7.50': [8000, 80], '192.168.7.60': [554] };
  let asks = 0;
  const search = createLocalSearch({
    store: { list: async () => [{ host: '192.168.7.9', name: 'Office' }, { registrationId: 'X' }] }, interfaces: () => wifi(),
    ask: async ({ port }) => { asks += 1; return new Map(port === 37020 ? [['192.168.7.9', readHikvisionAnswer(Buffer.from(HIK))]] : []); },
    probe: async (host, port) => Boolean(open[host]?.includes(port)),
    page: async ({ port, useHttps }) => ({ brand: null, kind: null, tag: '', httpPort: port, useHttps }),
  });
  const [a, b] = await Promise.all([search.run(), search.run()]);
  assert.equal(a, b);
  assert.equal(asks, 2);
  assert.deepEqual(a.devices.map((d) => [d.address, d.brand, d.savedAs]), [['192.168.7.5', 'cpplus', null], ['192.168.7.9', 'hikvision', 'Office'], ['192.168.7.60', null, null]]);
  assert.deepEqual(a.networks, [{ from: '192.168.7.1', to: '192.168.7.254' }]);
});

let restore;
before(() => { restore = installFakeDom(); });
after(() => restore());
const texts = (node) => [node.textContent, ...node.strings, ...node.children.flatMap(texts)].filter(Boolean).join(' | ');

test('the list: pick one and the address, brand and ports are filled in; added ones cannot be picked', async () => {
  const { createFoundList, formValuesOf } = await import('../public/js/desktop/found-list.js');
  const box = document.createElement('div');
  const picked = [];
  const near = createFoundList(box, { onPick: (d) => picked.push(d), client: { search: async () => ({ networks: [{ from: 'a', to: 'b' }], devices: [
    { address: '192.168.7.5', brand: 'cpplus', kind: 'recorder', model: '', tag: '', httpPort: 443, useHttps: true, sdkPort: 25001, savedAs: null },
    { address: '192.168.7.9', brand: 'hikvision', kind: null, model: '', tag: 'J0471', httpPort: 80, useHttps: false, sdkPort: null, savedAs: 'Office' },
  ] }) } });
  await near.start();
  assert.match(texts(box), /CP Plus recorder \| 192\.168\.7\.5/);
  assert.match(texts(box), /Hikvision recorder or camera \| 192\.168\.7\.9 · serial starts with J0471 · added as Office/);
  const [, first, second] = box.querySelectorAll('button');
  assert.notEqual(second.getAttribute('disabled'), null);
  first.click();
  assert.deepEqual(formValuesOf(picked[0]), { host: '192.168.7.5', vendor: 'cpplus', httpPort: '443', useHttps: true, sdkPort: '25001' });
  assert.equal(near.unpick(), true);
  assert.equal(near.unpick(), false);
});

test('the list says so when nothing is found or the search fails', async () => {
  const { createFoundList } = await import('../public/js/desktop/found-list.js');
  const box = document.createElement('div');
  await createFoundList(box, { onPick() {}, client: { search: async () => ({ devices: [], networks: [{ from: '10.0.0.1', to: '10.0.0.254' }] }) } }).start();
  assert.match(texts(box), /Nothing found at 10\.0\.0\.1 to 10\.0\.0\.254/);
  await createFoundList(box, { onPick() {}, client: { search: async () => { throw new Error('No.'); } } }).start();
  assert.match(texts(box), /didn't work: No\..*Search again/);
});
