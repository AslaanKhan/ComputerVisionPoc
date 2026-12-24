import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublisher, makeKey, recorderIdFrom } from '../src/publish.js';
import { L1, L2, OWNER_DOC, startWorld } from './helpers/world.js';

const NEW = 'cccc0001';
const LINK = Object.freeze({ kind: 'isup', now: { enabled: false, address: '', port: null, deviceId: '', connected: null }, hikConnect: { enabled: true, connected: true }, before: null, supported: true });

/** A signed-in app whose recorder L1 can be connected; `engineSays` changes what the engine answers. */
async function setup(t, { link = LINK, connect = () => [200, { ...LINK, before: LINK.now }], doc = OWNER_DOC, vendor = 'hikvision' } = {}) {
  const w = await startWorld(t, { doc });
  const local = { id: L1, name: 'Shed', updatedAt: '1', host: '192.168.1.9', vendor };
  w.engine.routes['GET /api/nvrs'] = [local, { id: L2, name: 'Office here', updatedAt: '1' }];
  w.engine.routes[`GET /api/nvrs/${L1}/overview`] = { device: { serialNumber: 'DS-7732NI0820CCWRJ13218363WCVU' } };
  w.engine.routes[`GET /api/nvrs/${L1}/server-link`] = link;
  w.engine.routes[`POST /api/nvrs/${L1}/server-link`] = connect;
  w.engine.routes[`DELETE /api/nvrs/${L1}/server-link`] = { now: LINK.now };
  w.server.routes['GET /api/status'] = { isup: { enabled: true, port: 7660 }, autoConnect: { enabled: true, port: 7000 } };
  const onServer = new Map();
  const add = ({ body }) => { onServer.set(NEW, { id: NEW, name: body.name, updatedAt: '1', registrationId: body.registrationId }); return [201, { id: NEW }]; };
  w.server.routes['GET /api/nvrs'] = () => [200, [...onServer.values()]];
  w.server.routes['POST /api/nvrs'] = add;
  w.server.routes[`DELETE /api/nvrs/${NEW}`] = () => { onServer.delete(NEW); return [200, {}]; };
  await w.gateway.readLocal();
  const warned = [];
  const publish = createPublisher({ memory: w.memory, serverUrl: 'https://203.0.113.5/nvr/', earlierHosts: ['198.51.100.7'], logger: { warn: (m) => warned.push(m) } });
  const ask = async (method, more = '', body = {}) => publish({ req: { method }, gateway: w.gateway, body: async () => body }, [L1, 'connection', ...(more ? [more] : [])]);
  const sent = (side, method, path) => w[side].asked.filter((a) => a.method === method && a.path === path);
  return { ...w, ask, sent, onServer, add, warned };
}

test('the Recorder ID comes from the serial number, and keys are fit for ISUP', () => {
  assert.equal(recorderIdFrom('DS-7732NI0820CCWRJ13218363WCVU'), 'J13218363');
  assert.equal(recorderIdFrom('8a0d-11cpazf9e72'), '8A0D11CPAZF9E72');
  assert.equal(recorderIdFrom('?'), '');
  assert.match(makeKey(), /^[A-Za-z0-9]{12}$/, 'some recorders take 12 characters at most');
  assert.notEqual(makeKey(), makeKey());
});

test('looking says what is connected now, and changes nothing', async (t) => {
  const w = await setup(t);
  const { data } = (await w.ask('GET')).json;
  assert.equal(data.hikConnect.connected, true);
  assert.deepEqual([data.address, data.port, data.canAdd, data.isOurs], ['203.0.113.5', 7660, true, false]);
  assert.equal(w.sent('server', 'POST', '/api/nvrs').length, 0);
});

test('Hikvision: the server waits for it, the recorder is told, and both use the same new key', async (t) => {
  const w = await setup(t);
  assert.equal((await w.ask('POST', '', {})).status, 400, 'only when confirmed');
  assert.equal((await w.ask('POST', '', { confirm: true })).status, 200);
  const there = w.sent('server', 'POST', '/api/nvrs')[0].body;
  const here = w.sent('engine', 'POST', `/api/nvrs/${L1}/server-link`)[0].body;
  assert.equal(there.registrationId, 'J13218363');
  assert.equal(there.isupKey, here.key);
  assert.deepEqual([here.address, here.port, here.deviceId], ['203.0.113.5', 7660, 'J13218363']);
  assert.equal(there.password, undefined);
  assert.equal(w.gateway.pairing.serverOf(L1), NEW, 'shown as one at once');
  assert.equal((await w.ask('POST', '', { confirm: true })).status, 409, 'not twice');
});

test('a restart the recorder needs is passed on, and done only when confirmed', async (t) => {
  const w = await setup(t, { connect: () => [200, { ...LINK, before: LINK.now, needsRestart: true }] });
  w.engine.routes[`POST /api/nvrs/${L1}/server-link/restart`] = { restarting: true };
  assert.equal((await w.ask('POST', '', { confirm: true })).json.data.needsRestart, true);
  assert.equal(w.sent('engine', 'POST', `/api/nvrs/${L1}/server-link/restart`).length, 0);
  await w.ask('POST', 'restart', {});
  await w.ask('POST', 'restart', { confirm: true });
  assert.deepEqual(w.sent('engine', 'POST', `/api/nvrs/${L1}/server-link/restart`).map((a) => a.body.confirm), [false, true]);
});

test('when the recorder refuses, the entry on the server goes again', async (t) => {
  const w = await setup(t, { connect: () => [409, { success: false, error: 'Not allowed.', code: 'FORBIDDEN' }] });
  const got = await w.ask('POST', '', { confirm: true });
  assert.match(got.json.error, /Not allowed\. Everything is as it was before\./);
  assert.equal(w.sent('server', 'DELETE', `/api/nvrs/${NEW}`).length, 1);
  assert.deepEqual(w.memory.get('published'), {});
  assert.match(w.warned.join(), /Shed: FORBIDDEN: Not allowed\./, 'the reason is in the log');
});

test('CP Plus: the login is tried here once before our server gets it', async (t) => {
  const w = await setup(t, { link: { ...LINK, kind: 'autoConnect', hikConnect: null }, vendor: 'cpplus' });
  const login = { username: 'admin', password: 'made-up' };
  w.engine.routes['POST /api/nvrs/test'] = () => [401, { success: false, error: 'x', code: 'AUTH_FAILED' }];
  const wrong = await w.ask('POST', '', { confirm: true, ...login });
  assert.equal(wrong.json.code, 'AUTH_FAILED');
  assert.equal(w.sent('engine', 'POST', '/api/nvrs/test').length, 1);
  assert.equal(w.sent('server', 'POST', '/api/nvrs').length, 0);
  w.engine.routes['POST /api/nvrs/test'] = {};
  assert.equal((await w.ask('POST', '', { confirm: true, ...login })).status, 200);
  const there = w.sent('server', 'POST', '/api/nvrs')[0].body;
  assert.deepEqual([there.vendor, there.username, there.password, there.isupKey], ['cpplus', 'admin', 'made-up', undefined]);
  assert.equal(w.sent('engine', 'POST', `/api/nvrs/${L1}/server-link`)[0].body.port, 7000);
});

test('progress: waiting, then a certificate to approve, then connected', async (t) => {
  const w = await setup(t);
  await w.ask('POST', '', { confirm: true });
  const stage = async () => (await w.ask('GET', 'progress')).json.data.stage;
  w.server.routes[`GET /api/nvrs/${NEW}/health`] = { status: 'offline' };
  w.server.routes[`GET /api/nvrs/${NEW}/certificate`] = { approved: '', waiting: [] };
  assert.equal(await stage(), 'waiting');
  w.server.routes[`GET /api/nvrs/${NEW}/certificate`] = { approved: '', waiting: [{ fingerprint: 'ab', ip: '198.51.100.2' }] };
  assert.equal(await stage(), 'certificate');
  w.server.routes[`GET /api/nvrs/${NEW}/health`] = { status: 'online' };
  assert.equal(await stage(), 'connected');
});

test('putting it back restores the recorder and removes only the entry this app made', async (t) => {
  const w = await setup(t);
  await w.ask('POST', '', { confirm: true });
  const back = await w.ask('DELETE');
  assert.equal(back.json.data.removed, true);
  assert.equal(w.sent('engine', 'DELETE', `/api/nvrs/${L1}/server-link`).length, 1);
  assert.equal(w.sent('server', 'DELETE', `/api/nvrs/${NEW}`).length, 1);
});

test('someone who may not add recorders on the server, or an ID in use, changes nothing on the recorder', async (t) => {
  const w = await setup(t, { doc: { ...OWNER_DOC, orgPerms: ['live.view'] } });
  assert.equal((await w.ask('POST', '', { confirm: true })).status, 403);
  const x = await setup(t);
  x.server.routes['POST /api/nvrs'] = () => [400, { success: false, code: 'VALIDATION', details: { issues: [{ path: ['registrationId'], message: 'already used by another recorder' }] } }];
  assert.match((await x.ask('POST', '', { confirm: true })).json.error, /already on our server/);
  for (const side of [w, x]) assert.equal(side.sent('engine', 'POST', `/api/nvrs/${L1}/server-link`).length, 0);
});

const LOST = () => [502, { success: false, error: 'Bad gateway.' }];

test('a lost answer after the server added it: the same entry is used, and none is left behind', async (t) => {
  const w = await setup(t);
  w.server.routes['POST /api/nvrs'] = (c) => { w.add(c); return LOST(); };
  assert.equal((await w.ask('POST', '', { confirm: true })).status, 200);
  assert.equal(w.memory.get('published')[L1].serverId, NEW);
  assert.equal(w.onServer.size, 1);
});

test('a lost answer before the server added it changes nothing, and trying again works', async (t) => {
  const w = await setup(t);
  w.server.routes['POST /api/nvrs'] = LOST;
  const got = await w.ask('POST', '', { confirm: true });
  assert.equal(got.status, 503);
  assert.match(got.json.error, /nothing was changed/);
  assert.equal(w.sent('engine', 'POST', `/api/nvrs/${L1}/server-link`).length, 0);
  w.server.routes['POST /api/nvrs'] = w.add;
  assert.equal((await w.ask('POST', '', { confirm: true })).status, 200);
});

test('an answer lost together with the connection: the entry found later can be removed', async (t) => {
  const w = await setup(t);
  const list = w.server.routes['GET /api/nvrs'];
  w.server.routes['POST /api/nvrs'] = (c) => { w.add(c); w.server.routes['GET /api/nvrs'] = LOST; return LOST(); };
  assert.equal((await w.ask('POST', '', { confirm: true })).status, 503);
  w.server.routes['GET /api/nvrs'] = list;
  assert.equal((await w.ask('GET')).json.data.unfinished, true);
  assert.equal((await w.ask('DELETE')).json.data.removed, true);
  assert.equal(w.onServer.size, 0);
  assert.equal((await w.ask('GET')).json.data.unfinished, false);
});

test("someone else's entry with this ID is never taken for ours", async (t) => {
  const w = await setup(t);
  w.onServer.set('dddd0001', { id: 'dddd0001', name: 'Theirs', updatedAt: '1', registrationId: 'J13218363' });
  assert.match((await w.ask('POST', '', { confirm: true })).json.error, /already on our server/);
  assert.equal(w.sent('server', 'POST', '/api/nvrs').length, 0);
});

test('the entry could not be removed: said, and finished later; one an admin removed is forgotten', async (t) => {
  const w = await setup(t);
  await w.ask('POST', '', { confirm: true });
  const remove = w.server.routes[`DELETE /api/nvrs/${NEW}`];
  w.server.routes[`DELETE /api/nvrs/${NEW}`] = LOST;
  assert.match((await w.ask('DELETE')).json.error, /earlier settings are back, but its entry is still on our server/);
  w.engine.routes[`DELETE /api/nvrs/${L1}/server-link`] = () => [404, { success: false, code: 'NOT_FOUND' }];
  assert.equal((await w.ask('GET')).json.data.unfinished, true);
  w.server.routes[`DELETE /api/nvrs/${NEW}`] = remove;
  assert.equal((await w.ask('DELETE')).status, 200);

  await w.ask('POST', '', { confirm: true });
  w.onServer.clear();
  assert.equal((await w.ask('GET')).json.data.serverId, null);
  assert.deepEqual(w.memory.get('published'), {});
});

test('put back from another organisation, or without the right: the recorder is not touched, unless only it is asked for', async (t) => {
  const w = await setup(t);
  await w.ask('POST', '', { confirm: true });
  const me = w.memory.get('me');
  const restores = () => w.sent('engine', 'DELETE', `/api/nvrs/${L1}/server-link`).length;
  w.memory.set('me', { ...me, orgs: [{ id: 'org1', name: 'Shops' }], capabilities: { ...OWNER_DOC, org: { id: 'org2' } } });
  const other = await w.ask('DELETE');
  assert.equal(other.json.code, 'OTHER_ORG');
  assert.match(other.json.error, /Switch to Shops/);
  w.memory.set('me', { ...me, capabilities: { ...OWNER_DOC, orgPerms: ['live.view'] } });
  assert.equal((await w.ask('DELETE')).json.code, 'PERMISSION_DENIED');
  assert.equal(restores(), 0);
  assert.equal((await w.ask('DELETE', '', { recorderOnly: true })).json.data.removed, false);
  assert.equal(restores(), 1);
  assert.equal(w.onServer.size, 1, 'left for someone who may remove it');
});

test('a recorder set to an earlier address of our server counts as connected to it', async (t) => {
  const w = await setup(t, { link: { ...LINK, now: { ...LINK.now, enabled: true, address: '198.51.100.7' } } });
  assert.equal((await w.ask('GET')).json.data.isOurs, true);
});
