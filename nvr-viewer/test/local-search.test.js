// Finding recorders on this PC's network: no login is ever sent, and only the person's own network is asked.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalSearch, readPage } from '../src/local-search/index.js';
import { readHikvisionAnswer, readOnvifAnswer } from '../src/local-search/answers.js';
import { namedNetworks, networksOf } from '../src/local-search/network.js';
import { MAX_NEARBY, nearbyNetworks } from '../src/local-search/nearby.js';
import { FakeElement, installFakeDom } from './helpers/fake-dom.js';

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
  assert.deepEqual(await readPage({ host: '192.168.7.9', port: 80, useHttps: false }, request), { brand: 'hikvision', kind: 'camera', tag: 'J0471', httpPort: 80, useHttps: false });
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
before(() => {
  restore = installFakeDom();
  globalThis.document.body = new FakeElement('body');
  FakeElement.prototype.showModal = function showModal() { this.open = true; };
  FakeElement.prototype.close = function close() { this.dispatch('close'); };
});
after(() => { restore(); delete FakeElement.prototype.showModal; delete FakeElement.prototype.close; });
const texts = (node) => [node.textContent, ...node.strings, ...node.children.flatMap(texts)].filter(Boolean).join(' | ');

const device = (over) => ({ address: '192.168.3.2', brand: 'hikvision', kind: null, model: '', tag: '', httpPort: 80, useHttps: false, sdkPort: null, savedAs: null, needsSetup: false, ...over });
const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise((r) => { setImmediate(r); }); };
const DEVICES = [
  device(), device({ address: '192.168.3.4', brand: 'cpplus', kind: 'recorder', httpPort: 443, useHttps: true, sdkPort: 25001 }),
  device({ address: '192.168.3.5', kind: 'camera', tag: 'J1926' }), device({ address: '192.168.3.9', kind: 'recorder', savedAs: 'Office' }),
];

/** Opens the search window. `answer(host, password)` stands in for signing in to a device. */
async function openWindow({ devices = DEVICES, search, answer = () => ({ vendor: 'hikvision', deviceName: 'Shop', cameraCount: 27 }) } = {}) {
  const { openFind } = await import('../public/js/desktop/find-dialog.js');
  const calls = { search: [], test: [], add: [], saved: [] };
  const closed = openFind({
    onSaved: (n) => calls.saved.push(n),
    client: { search: async (ranges) => { calls.search.push(ranges); return search ? search(ranges) : { devices, networks: [{ from: '192.168.4.1', to: '192.168.4.254' }] }; } },
    recorders: { testNvr: async (i) => { calls.test.push(i); return answer(i.host, i.password); }, addNvr: async (i) => { calls.add.push(i); return { id: 'x', name: i.name }; } },
  });
  await settle();
  const dialog = document.body.children.at(-1);
  const all = (tag) => dialog.querySelectorAll(tag);
  const press = async (text) => { const b = all('button').find((x) => x.textContent === text); assert.ok(b, `there is a button "${text}"`); b.click(); await settle(); };
  const boxes = () => all('input').filter((x) => x.getAttribute('type') === 'checkbox');
  const tick = (box, on = true) => { box.checked = on; box.dispatch('change'); };
  const type = (input, value) => { input.value = value; input.dispatch('input'); };
  const logins = () => all('input').filter((x) => ['32', '64'].includes(x.getAttribute('maxlength')));
  const says = () => texts(dialog);
  return { closed, calls, dialog, all, press, boxes, tick, type, logins, says };
}

test('the window searches when opened, puts single cameras apart, and tells what is added already', async () => {
  const w = await openWindow();
  assert.deepEqual(w.calls.search, [[]]);
  assert.match(w.says(), /4 devices found/);
  assert.match(w.says(), /Recorders.*Hikvision recorder or camera.*192\.168\.3\.2.*CP Plus recorder.*added as Office.*Cameras.*192\.168\.3\.5 · camera|Recorders.*192\.168\.3\.2.*Office.*Cameras.*192\.168\.3\.5/s);
  assert.equal(w.boxes().filter((b) => b.getAttribute('disabled') !== null).length, 1, 'the added one cannot be ticked');
  assert.equal(w.all('button').find((b) => b.textContent === 'Continue').disabled, true);
  await w.press('Select all');
  assert.ok(w.all('button').some((b) => b.textContent === 'Continue with 3'));
  assert.equal(w.calls.test.length, 0, 'nothing is signed in to yet');
  w.dialog.close();
  assert.equal(await w.closed, 0);
});

test('several are added with one login; each is tried once, and one that refuses does not stop the others', async () => {
  const w = await openWindow({ answer: (host) => { if (host === '192.168.3.4') throw Object.assign(new Error('no'), { code: 'AUTH_FAILED' }); return { vendor: 'hikvision', deviceName: 'Shop', cameraCount: 27, httpPort: 80, ...(host.endsWith('.5') ? { deviceKind: 'camera' } : {}) }; } });
  await w.press('Select all');
  await w.press('Continue with 3');
  const [user, pass] = w.logins();
  w.type(user, 'admin');
  assert.equal(w.all('button').find((b) => b.textContent === 'Add 3').disabled, true, 'the password is missing');
  w.type(pass, 'made-up');
  await w.press('Add 3');
  assert.deepEqual(w.calls.test.map((i) => i.host), ['192.168.3.2', '192.168.3.4', '192.168.3.5']);
  assert.deepEqual([w.calls.test[1].vendor, w.calls.test[1].httpPort, w.calls.test[1].useHttps, w.calls.test[1].sdkPort], ['cpplus', '443', true, '25001']);
  assert.deepEqual(w.calls.add.map((i) => [i.name, i.deviceKind]), [['Shop', undefined], ['Shop 192.168.3.5', 'camera']], 'two of one name are told apart');
  assert.match(w.says(), /Added as Shop · 27 cameras/);
  assert.match(w.says(), /did not accept this user name or password/);
  await w.press('Try that one again');
  assert.equal(w.calls.test.length, 3, 'never tried again by itself');
  assert.match(w.says(), /192\.168\.3\.4/);
  w.dialog.close();
  assert.equal(await w.closed, 2);
  assert.equal(w.calls.saved.length, 2);
});

test('different logins: each device gets its own', async () => {
  const w = await openWindow();
  const [first, second] = w.boxes();
  w.tick(first);
  w.tick(second);
  await w.press('Continue with 2');
  w.tick(w.boxes().at(-1));
  w.logins().slice(2).forEach((input, i) => w.type(input, ['admin', 'one', 'boss', 'two'][i]));
  await w.press('Add 2');
  assert.deepEqual(w.calls.test.map((i) => [i.username, i.password]), [['admin', 'one'], ['boss', 'two']]);
  w.dialog.close();
  await w.closed;
});

test('nothing found, or a failed search: it says where it looked and offers another network', async (t) => {
  const kept = new Map();
  globalThis.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) };
  t.after(() => { delete globalThis.localStorage; });
  const w = await openWindow({ search: (ranges) => { if (ranges.length > 1) throw new Error('No.'); return { devices: ranges.length ? [device()] : [], networks: [{ from: '192.168.4.1', to: '192.168.4.254' }] }; } });
  assert.match(w.says(), /No recorder or camera answered\. Searched 192\.168\.4\.x\./);
  w.all('input')[0].value = '192.168.3.x';
  await w.press('Search again');
  assert.deepEqual(w.calls.search.at(-1), ['192.168.3.x']);
  assert.match(w.says(), /1 device found/);
  w.all('input').at(-1).value = '192.168.3.x, 10.0.0.x';
  await w.press('Search again');
  assert.match(w.says(), /The search didn't work: No\./);
  w.dialog.close();
  await w.closed;
});

test('other networks a person names: private ones only, and at most four', async () => {
  const good = namedNetworks(['192.168.3.x', ' 192.168.3.x', '10.0.5.0/24', '172.16.9.44', '192.168.8']);
  assert.deepEqual(good.ranges.map((r) => [r.from, r.to, r.hosts.length, r.address]), [['192.168.3.1', '192.168.3.254', 254, null], ['10.0.5.1', '10.0.5.254', 254, null], ['172.16.9.1', '172.16.9.254', 254, null], ['192.168.8.1', '192.168.8.254', 254, null]]);
  assert.deepEqual(namedNetworks(['8.8.8.x', 'shop', '192.168.300.x', '192.168.0.0/16', '127.0.0.1']).bad.length, 5);
  const asked = [];
  const looked = new Set();
  const search = createLocalSearch({
    store: { list: async () => [] }, interfaces: () => wifi('192.168.4.75/24'), ask: async ({ address }) => { asked.push(address); return new Map(); },
    probe: async (host, port) => { looked.add(host); return host === '192.168.3.2' && [80, 8000, 554].includes(port); },
    page: async ({ port, useHttps }) => ({ brand: 'hikvision', kind: null, tag: '', httpPort: port, useHttps }),
  });
  assert.deepEqual((await search.run()).devices, []);
  assert.ok(![...looked].some((h) => h.startsWith('192.168.3.')), 'only this PC\'s own network unless asked');
  const got = await search.run({ ranges: ['192.168.3.x', '192.168.4.x'] });
  assert.deepEqual(got.devices.map((d) => d.address), ['192.168.3.2']);
  assert.deepEqual(got.networks.map((n) => n.from), ['192.168.4.1', '192.168.3.1'], 'this PC\'s own is not searched twice');
  assert.ok(asked.every((a) => a === '192.168.4.75'));
  await assert.rejects(search.run({ ranges: ['8.8.8.x'] }), { code: 'VALIDATION' });
  await assert.rejects(search.run({ ranges: [1, 2, 3, 4, 5].map((n) => `10.0.${n}.x`) }), { code: 'VALIDATION' });
});

test('the other networks on the router are found and searched by themselves, not this PC\'s or its virtual machines\'', async () => {
  const adapters = { ...wifi('192.168.4.75/24'), 'VMware Network Adapter VMnet8': [{ family: 'IPv4', internal: false, address: '192.168.233.1', cidr: '192.168.233.1/24' }] };
  const asked = [];
  const ping = async (prefixes) => { asked.push(prefixes); return ['192.168.1.1', '192.168.3.1', '192.168.3.254', '192.168.4.1', '192.168.233.1']; };
  assert.deepEqual(await nearbyNetworks(adapters, { ping }), ['192.168.3.x', '192.168.1.x'], 'nearest first');
  await nearbyNetworks(wifi('10.1.2.3/16'), { ping });
  assert.deepEqual(asked, [['192.168'], ['10.1', '192.168']]);
  assert.equal((await nearbyNetworks(adapters, { ping: async () => Array.from({ length: 40 }, (_, i) => `192.168.${i + 10}.1`) })).length, MAX_NEARBY);
  assert.deepEqual(await nearbyNetworks({}, { ping: async () => assert.fail('not on a network') }), []);
  const warned = [];
  assert.deepEqual(await nearbyNetworks(adapters, { ping: async () => { throw new Error('blocked'); }, logger: { warn: (m) => warned.push(m) } }), []);
  assert.match(warned[0], /blocked/);

  const search = createLocalSearch({
    store: { list: async () => [] }, interfaces: () => adapters, nearby: (a) => nearbyNetworks(a, { ping }), ask: async () => new Map(),
    probe: async (host, port) => host === '192.168.3.2' && [80, 554].includes(port), page: async ({ port, useHttps }) => ({ brand: 'hikvision', kind: null, tag: '', httpPort: port, useHttps }),
  });
  const got = await search.run({ ranges: ['192.168.3.x'] });
  assert.deepEqual([got.networks.map((n) => n.from), got.devices.map((d) => d.address)], [['192.168.4.1', '192.168.3.1', '192.168.1.1'], ['192.168.3.2']]);
});

test('a Hikvision recorder that names no brand is known by its page; its cameras say they are cameras', async () => {
  const web = (html, realm) => async (r) => (r.url.endsWith('/deviceInfo')
    ? { status: 401, headers: {}, rawHeaders: ['WWW-Authenticate', `Digest realm="${realm}", nonce="x"`], body: Buffer.from('') } : { status: 200, headers: {}, body: Buffer.from(html) });
  const at = { host: '192.168.3.2', port: 80, useHttps: false };
  const go = '<title></title><script>window.location.href = "./doc/page/login.asp?_" + 1;</script>';
  const recorder = await readPage(at, web(go, '78e0b0574b17d705b89c7306'));
  assert.deepEqual([recorder.brand, recorder.kind], ['hikvision', null]);
  const camera = await readPage(at, web(go, 'IP Camera(J1926)'));
  assert.deepEqual([camera.brand, camera.kind, camera.tag], ['hikvision', 'camera', 'J1926']);
  assert.equal((await readPage(at, web('<title>Router</title>', 'router'))).brand, null);
});

test('closed while signing in: that one is not added, and the window counts as closed only then', async () => {
  let go;
  const w = await openWindow({ answer: () => new Promise((r) => { go = () => r({ vendor: 'hikvision', deviceName: 'Shop' }); }) });
  w.tick(w.boxes()[0]);
  await w.press('Continue with 1');
  w.logins().slice(0, 2).forEach((input) => w.type(input, 'made-up'));
  await w.press('Add it');
  let isClosed = false;
  w.closed.then(() => { isClosed = true; });
  w.dialog.close();
  await settle();
  assert.equal(isClosed, false);
  go();
  assert.equal(await w.closed, 0);
  assert.equal(w.calls.add.length, 0);
});

test('a slow network: what was found in time is shown, and it says some may be missing', async () => {
  const search = createLocalSearch({
    store: { list: async () => [] }, interfaces: () => wifi('192.168.7.1/29'), ask: async () => new Map(), searchMs: 80,
    probe: async (host, port) => ['192.168.7.2', '192.168.7.3'].includes(host) && [80, 554].includes(port),
    page: ({ host, port, useHttps }) => (host.endsWith('.3') ? new Promise(() => {}) : Promise.resolve({ brand: 'cpplus', kind: 'recorder', tag: '', httpPort: port, useHttps })),
  });
  const got = await search.run();
  assert.deepEqual([got.isPartial, got.devices.map((d) => d.address)], [true, ['192.168.7.2']]);
});

test('one network written two ways is one, and what a device says of itself wins over only looking', async () => {
  assert.equal(namedNetworks(['192.168.3.x', '192.168.3.0/24', '192.168.3.7']).ranges.length, 1);
  const search = createLocalSearch({
    store: { list: async () => [] }, interfaces: () => wifi('192.168.7.70/28'),
    ask: async ({ port }) => new Map(port === 37020 ? [['192.168.7.66', { brand: 'hikvision', model: 'DS-7732NI-K4', kind: 'recorder', httpPort: 80, needsSetup: true }]] : []),
    probe: async (host, port) => host === '192.168.7.66' && [80, 554].includes(port), page: async ({ port, useHttps }) => ({ brand: 'hikvision', kind: null, tag: '', httpPort: port, useHttps }),
  });
  const [only] = (await search.run({ ranges: ['192.168.7.x'] })).devices;
  assert.deepEqual([only.model, only.needsSetup], ['DS-7732NI-K4', true]);
});
