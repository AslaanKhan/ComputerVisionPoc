// "Watch from anywhere": connecting a recorder on this network to our server, and putting it back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hikvisionLink } from '../src/server-link/hikvision-link.js';
import { createServerLink } from '../src/server-link/index.js';
import { createJsonSeal } from '../src/crypto/json-seal.js';
import { IsapiError } from '../src/isapi/client.js';
import { parseXml } from '../src/isapi/parsers.js';

const OURS = Object.freeze({ address: '203.0.113.5', port: 7660, deviceId: 'J13218363', key: 'made-up-key-1' });
const NVR = Object.freeze({ id: 'aaaa1111', name: 'Shop', host: '192.168.1.9' });
const EHOME = `<?xml version="1.0"?><Ehome version="2.0" xmlns="http://www.hikvision.com/ver20/XMLSchema"><enabled>true</enabled><addressingFormatType>hostname</addressingFormatType><hostName>old.example.test</hostName><portNo>7665</portNo><deviceID>OLD1</deviceID><registerStatus>true</registerStatus><protocolVersion>v4.0</protocolVersion><key>******</key><videoGatewayPort>8000</videoGatewayPort></Ehome>`;
const xmlOf = (body) => ({ body: Buffer.from(body) });

/** A Hikvision recorder's two documents; `takes` false keeps its old settings while answering OK. */
function hikvision({ ehome = EHOME, takes = true, refuse = null } = {}) {
  const state = { ehome, puts: [] };
  const client = {
    get: async (p) => {
      if (p === '/ISAPI/System/Network/Ehome') return xmlOf(state.ehome);
      if (p === '/ISAPI/System/Network/EZVIZ') return xmlOf('<EZVIZ><enabled>true</enabled><registerStatus>true</registerStatus></EZVIZ>');
      throw new IsapiError('NOT_FOUND');
    },
    put: async (p, body) => { if (refuse) throw new IsapiError(refuse); state.puts.push(body); if (takes) state.ehome = body; return xmlOf('<ResponseStatus><statusCode>1</statusCode></ResponseStatus>'); },
  };
  return { state, service: { settingsClient: async () => ({ brand: 'hikvision', client }) } };
}
const DVRIP = Object.freeze({ TCPPort: 25001, RegisterServer: { DeviceID: 'NVR001', Enable: true, Servers: [{ Address: 'old.example.test', Port: 7000 }] } });
function cpplus() {
  const state = { table: structuredClone(DVRIP), sent: [] };
  const client = { rpc: async (method, params) => {
    state.sent.push([method, params]);
    if (method === 'configManager.getConfig') return { result: true, params: { table: structuredClone(state.table) } };
    if (method === 'DVRIP.getAutoRegisterState') return { result: true, params: { States: [{ Ip: '198.51.100.4', Port: 7000, IsOnline: true }] } };
    if (method === 'configManager.setConfig') { state.table = params.table; return { result: true, params: { options: [] } }; }
    return { result: false };
  } };
  return { state, service: { settingsClient: async () => ({ brand: 'cpplus', client }) } };
}
async function setup(t, service, serialOf) {
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-link-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'server-links.json');
  const seal = createJsonSeal(randomBytes(32).toString('base64'));
  return { file, dir, link: createServerLink({ service, file, seal, serialOf }), again: (key = seal) => createServerLink({ service, file, seal: key, serialOf }) };
}
const ehomeOf = (xml) => parseXml(xml).Ehome;

test('Hikvision: shows what is connected now and Hik-Connect, and changes nothing by looking', async (t) => {
  const { state, service } = hikvision();
  const { link } = await setup(t, service);
  const got = await link.read(NVR);
  assert.deepEqual(got.now, { enabled: true, address: 'old.example.test', port: 7665, deviceId: 'OLD1', connected: true });
  assert.deepEqual(got.hikConnect, { enabled: true, connected: true });
  assert.equal(got.supported, true);
  assert.equal(got.before, null);
  assert.equal(state.puts.length, 0);
});

test('Hikvision: connects to our server with ISUP 5.0, keeps the rest, and puts it back without a key of stars', async (t) => {
  const { state, service } = hikvision();
  const { link, again, file } = await setup(t, service);
  const done = await link.connect(NVR, OURS);
  const doc = ehomeOf(state.ehome);
  assert.equal(String(doc.ipAddress), OURS.address);
  assert.equal(doc.addressingFormatType, 'ipaddress');
  assert.equal(doc.hostName, undefined, 'one way to name the server, never both');
  assert.equal(doc.protocolVersion, 'v5.0');
  assert.equal(doc.key, OURS.key);
  assert.equal(String(doc.videoGatewayPort), '8000');
  assert.equal(done.before.address, 'old.example.test');
  assert.doesNotMatch(await readFile(file, 'utf8'), /old\.example|made-up/);

  // A second try keeps the first settings, not ours; and they survive a restart of the app.
  await link.connect(NVR, { ...OURS, port: 7661 });
  const back = await again().putBack(NVR);
  assert.equal(back.now.address, 'old.example.test');
  assert.equal(back.before, null);
  assert.doesNotMatch(state.ehome, /\*\*\*/);
  await assert.rejects(link.putBack(NVR), { code: 'NOT_FOUND' });
});

test('Hikvision: a recorder connected by IP address takes our domain name, with the IP gone, and gets its IP back', async (t) => {
  const byIp = EHOME.replace('<addressingFormatType>hostname</addressingFormatType><hostName>old.example.test</hostName>', '<addressingFormatType>ipaddress</addressingFormatType><ipAddress>203.0.113.9</ipAddress>');
  const { state, service } = hikvision({ ehome: byIp });
  const { link } = await setup(t, service);
  await link.connect(NVR, { ...OURS, address: 'nvr.example.test' });
  const doc = ehomeOf(state.ehome);
  assert.deepEqual([doc.addressingFormatType, doc.hostName, doc.ipAddress], ['hostname', 'nvr.example.test', undefined]);
  assert.equal((await link.putBack(NVR)).now.address, '203.0.113.9');
});

test('Hikvision: a model that takes an IP address only gets the one our name points to', async () => {
  const to = { ...OURS, address: 'nvr.example.test' };
  const ip = { ...OURS, address: '203.0.113.5' };
  const waysOf = (caps, findIp = async () => ip.address) => hikvisionLink({ get: async () => { if (!caps) throw new IsapiError('NOT_FOUND'); return xmlOf(caps); } }, { findIp }).waysTo(to);
  const says = (opt) => `<Ehome><addressingFormatType opt="${opt}"/></Ehome>`;
  assert.deepEqual(await waysOf(says('ipaddress')), [ip]);
  assert.deepEqual(await waysOf(says('ipaddress,hostname')), [to]);
  assert.deepEqual(await waysOf('<Ehome><addressingFormatType>ipaddress</addressingFormatType><ipAddress>1.2.3.4</ipAddress></Ehome>'), [to, ip], 'as a DS-7632NI-K2 answers: only what is set now');
  assert.deepEqual(await waysOf(null), [to, ip], 'it does not say: the name first');
  assert.deepEqual(await waysOf(says('ipaddress'), async () => { throw new Error('no DNS'); }), [to]);
});

test('Hikvision: a form refused with a name is sent once more with the IP address; other failures are not', async (t) => {
  const { state, service } = hikvision();
  const settings = service.settingsClient;
  let code = 'HTTP_ERROR';
  let tries = 0;
  const picky = { settingsClient: async () => { const s = await settings(); return { ...s, client: { ...s.client, put: async (p, body) => { tries += 1; if (/hostname/.test(body)) throw Object.assign(new IsapiError(code), code === 'HTTP_ERROR' ? { reason: 'badXmlContent' } : {}); return s.client.put(p, body); } } }; } };
  const { link } = await setup(t, picky);
  const done = await link.connect(NVR, { ...OURS, address: 'localhost' });
  assert.deepEqual([done.now.address, done.now.deviceId, tries], ['127.0.0.1', OURS.deviceId, 2]);
  assert.equal(ehomeOf(state.ehome).hostName, undefined);
  code = 'TIMEOUT';
  tries = 0;
  await assert.rejects(link.connect(NVR, { ...OURS, address: 'localhost' }), { code: 'TIMEOUT' });
  assert.equal(tries, 1);
});

test('Hikvision: one that needs a restart says so until it was restarted, also when its settings go back', async (t) => {
  const { state, service } = hikvision();
  const settings = service.settingsClient;
  const slow = { settingsClient: async () => { const s = await settings(); return { ...s, client: { ...s.client, put: async (p, body) => { if (p !== '/ISAPI/System/reboot') await s.client.put(p, body); else state.restarted = (state.restarted ?? 0) + 1; return xmlOf('<ResponseStatus><statusCode>7</statusCode><statusString>Reboot Required</statusString><subStatusCode>rebootRequired</subStatusCode></ResponseStatus>'); } } }; } };
  const { link } = await setup(t, slow);
  const done = await link.connect(NVR, OURS);
  assert.deepEqual([done.before.needsRestart, (await link.read(NVR)).before.needsRestart, state.restarted], [true, true, undefined], 'never restarted by itself');
  assert.deepEqual(await link.restart(NVR), { restarting: true });
  assert.deepEqual([state.restarted, (await link.read(NVR)).before.needsRestart], [1, false]);
  assert.equal((await link.putBack(NVR)).needsRestart, true);
});

test('Hikvision: the recorder\'s own reason for refusing reaches the person and the log; a missing right keeps its own words', async (t) => {
  const refuseWith = (reason) => { const got = hikvision(); const settings = got.service.settingsClient; return { settingsClient: async () => { const s = await settings(); return { ...s, client: { ...s.client, put: async () => { throw Object.assign(new IsapiError('FORBIDDEN'), { reason }); } } }; } }; };
  const warned = [];
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-link-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const make = (reason, n) => createServerLink({ service: refuseWith(reason), file: path.join(dir, `${n}.json`), seal: createJsonSeal(randomBytes(32).toString('base64')), logger: { info() {}, warn: (m) => warned.push(m) } });
  await assert.rejects(make('badXmlContent', 1).connect(NVR, OURS), { code: 'REJECTED', message: /It says: badXmlContent/ });
  assert.match(warned[0], /Shop.*isup.*badXmlContent.*Sent: .*<protocolVersion>v5\.0<.*<key>\(hidden\)<.*It had: .*v4\.0/);
  assert.ok(!warned.join().includes(OURS.key), 'never the key');
  await assert.rejects(make('lowPrivilege', 2).connect(NVR, OURS), { code: 'FORBIDDEN' });
});

test('Hikvision: a model without a key setting, or with other names, is not touched', async (t) => {
  for (const ehome of ['<Ehome><enabled>false</enabled><addressingFormatType>ipaddress</addressingFormatType><portNo>7660</portNo><deviceID></deviceID></Ehome>', '<EhomeList><Ehome><id>1</id></Ehome></EhomeList>']) {
    const { state, service } = hikvision({ ehome });
    const { link } = await setup(t, service);
    assert.equal((await link.read(NVR)).supported, false);
    await assert.rejects(link.connect(NVR, OURS), { code: 'NOT_SUPPORTED' });
    assert.equal(state.puts.length, 0);
  }
});

test('a recorder that says yes but keeps its settings is reported, and a refusal reaches the person', async (t) => {
  const a = await setup(t, hikvision({ takes: false }).service);
  await assert.rejects(a.link.connect(NVR, OURS), { code: 'NOT_APPLIED' });
  assert.equal((await a.link.read(NVR)).before.address, 'old.example.test');
  const b = await setup(t, hikvision({ refuse: 'FORBIDDEN' }).service);
  await assert.rejects(b.link.connect(NVR, OURS), { code: 'FORBIDDEN' });
});

test('after a refused change nothing is left to put back, also when the recorder refuses every write', async (t) => {
  const { state, service } = hikvision({ refuse: 'FORBIDDEN' });
  const { link } = await setup(t, service);
  await assert.rejects(link.connect(NVR, OURS), { code: 'FORBIDDEN' });
  const back = await link.putBack(NVR);
  assert.equal(back.now.address, 'old.example.test');
  assert.equal(back.before, null);
  assert.equal(state.ehome, EHOME);
});

test('CP Plus: replaces the one server there with the web page\'s own command, and puts it back', async (t) => {
  const { state, service } = cpplus();
  const { link } = await setup(t, service);
  const { key, ...ours } = OURS;
  const seen = await link.read(NVR);
  assert.deepEqual(seen.now, { enabled: true, address: 'old.example.test', port: 7000, deviceId: 'NVR001', connected: true });
  assert.equal(seen.hikConnect, null);
  await link.connect(NVR, ours);
  assert.deepEqual(state.table, { TCPPort: 25001, RegisterServer: { DeviceID: ours.deviceId, Enable: true, Servers: [{ Address: ours.address, Port: ours.port }] } });
  assert.deepEqual(Object.keys(state.sent.find(([m]) => m === 'configManager.setConfig')[1]), ['name', 'table', 'options']);
  await link.putBack(NVR);
  assert.deepEqual(state.table, DVRIP);
});

test('nonsense is refused before the recorder is asked; one change at a time; other kinds are not offered', async (t) => {
  const { state, service } = hikvision();
  const { link } = await setup(t, service);
  for (const bad of [{ address: 'a b' }, { address: 'x"/>' }, { port: 0 }, { port: '7660' }, { deviceId: 'no spaces' }, { key: 'short' }]) await assert.rejects(link.connect(NVR, { ...OURS, ...bad }), { code: 'VALIDATION' });
  assert.equal(state.puts.length, 0);
  const [first, second] = await Promise.allSettled([link.connect(NVR, OURS), link.connect(NVR, OURS)]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.reason.code, 'BUSY');
  await assert.rejects(link.read({ id: NVR.id, registrationId: 'X' }), { code: 'NOT_SUPPORTED' });
  await assert.rejects(link.read({ ...NVR, deviceKind: 'camera' }), { code: 'NOT_SUPPORTED' });
});

test('one recorder\'s earlier settings are never written to another that now has its address', async (t) => {
  let serial = 'SERIAL-A';
  const { state, service } = hikvision();
  const { link } = await setup(t, service, async () => serial);
  await link.connect(NVR, OURS);
  serial = 'SERIAL-B';
  await assert.rejects(link.putBack(NVR), { code: 'NOT_SAME' });
  assert.equal(state.puts.length, 1);
  assert.equal(await link.hasKept(NVR.id), true, 'still kept');
  serial = 'SERIAL-A';
  assert.equal((await link.putBack(NVR)).wasChanged, true);
  assert.equal(await link.hasKept(NVR.id), false);
});

test('kept settings that no longer open are put aside, and the rest goes on', async (t) => {
  const { service } = hikvision();
  const { link, again, dir } = await setup(t, service);
  await link.connect(NVR, OURS);
  const other = again(createJsonSeal(randomBytes(32).toString('base64')));
  assert.equal((await other.read(NVR)).before, null);
  await other.forget(NVR.id);
  assert.ok((await readdir(dir)).some((name) => name.includes('unreadable')));
});

test('Hikvision: earlier settings that name the server both ways go back with only the one in use', async (t) => {
  const both = EHOME.replace('<hostName>', '<ipAddress>0.0.0.0</ipAddress><hostName>');
  const { state, service } = hikvision({ ehome: both });
  const { link } = await setup(t, service);
  await link.connect(NVR, OURS);
  await link.putBack(NVR);
  const doc = ehomeOf(state.puts.at(-1));
  assert.deepEqual([doc.hostName, doc.ipAddress, doc.key], ['old.example.test', undefined, undefined]);
});
