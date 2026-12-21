// The installer's raw command (RPC) console: off unless NVR_APP_RPC_CONSOLE=1, and even then a
// CP Plus recorder only gets read commands, so the console cannot get around the CP Plus write
// switches (drivers/observed-commands.js). Recorders are faked; nothing leaves this machine.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { createNvrService } from '../src/nvr-service.js';
import { cpplusDriver } from '../src/drivers/cpplus.js';
import { isReadOnlyRpc } from '../src/drivers/rpc-read-only.js';
import { NOT_OBSERVED_REASON } from '../src/drivers/observed-commands.js';
import { CONFIG } from '../src/config.js';

const CPPLUS = Object.freeze({ id: 'c0ffee01', name: 'Office', updatedAt: 't1', vendor: 'cpplus', host: '192.0.2.10', port: 37777, username: 'u', password: 'p' });
const silent = { info() {}, warn() {}, error() {} };
const servers = [];
after(() => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))));

function fakeSession() {
  const sent = [];
  return { sent, rpc: async (method, params) => { sent.push({ method, params }); return { result: true, params: { type: 'CP-UNR' } }; } };
}

async function startApp({ rpcConsole }) {
  const session = fakeSession();
  const acquired = [];
  const cpplus = {
    acquire: async (nvr) => { acquired.push(nvr.id); return session; },
    openOnce: async () => session, registeredSession: () => null, release() {}, dropSession: () => 'x',
  };
  const service = createNvrService({ cpplus });
  const store = { get: (id) => (id === CPPLUS.id ? CPPLUS : null), list: () => [CPPLUS] };
  const media = { status: () => ({ running: false, reason: '', url: '' }), target: () => null };
  const server = createApp({ store, service, media, publicDir: CONFIG.publicDir, logger: silent, rpcConsole });
  servers.push(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body) => {
    const res = await fetch(base + url, {
      method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  return { call, session, acquired };
}

test('read commands only: get…, list…, instances and keep-alive; anything else is a change', () => {
  for (const m of ['magicBox.getDeviceType', 'configManager.getConfig', 'configManager.getMemberNames', 'global.getCurrentTime',
    'LogicDeviceManager.getCameraState', 'LogicDeviceManager.secGetCameraAll', 'system.listMethod', 'mediaFileFind.factory.instance',
    'Security.getEncryptInfo', 'global.keepAlive']) {
    assert.equal(isReadOnlyRpc(m), true, m);
  }
  for (const m of ['configManager.setConfig', 'LogicDeviceManager.secSetCamera', 'ptz.start', 'ptz.stop', 'ptz.getCurrentProtocolCaps',
    'magicBox.reboot', 'magicBox.shutdown', 'magicBox.resetSystem', 'upgrader.start', 'userManager.deleteUser', 'userManager.addUser',
    'configManager.restore', 'deviceDiscovery.start', 'getter', 'magicBox.getawayAndSet', 'magicBox', '', null, 'a..getConfig']) {
    assert.equal(isReadOnlyRpc(m), false, String(m));
  }
});

test('the CP Plus driver itself refuses a change sent through the console', async () => {
  const session = fakeSession();
  await assert.rejects(cpplusDriver.rawRpc(session, 'configManager.setConfig', { name: 'General' }),
    (err) => err.code === 'NOT_SUPPORTED' && err.message === NOT_OBSERVED_REASON);
  await assert.rejects(cpplusDriver.rawRpc(session, 'LogicDeviceManager.secSetCamera', {}, { secure: true }), { code: 'NOT_SUPPORTED' });
  assert.deepEqual(session.sent, [], 'nothing reaches the recorder');
  const reply = await cpplusDriver.rawRpc(session, 'magicBox.getDeviceType', null);
  assert.equal(reply.result, true);
  assert.deepEqual(session.sent.map((s) => s.method), ['magicBox.getDeviceType']);
});

test('the console is off by default: no route, and /api/status says so', async () => {
  const { call, acquired } = await startApp({ rpcConsole: false });
  const res = await call('POST', `/api/nvrs/${CPPLUS.id}/rpc`, { method: 'magicBox.getDeviceType' });
  assert.equal(res.status, 404);
  assert.match(res.body.error, /NVR_APP_RPC_CONSOLE/);
  assert.deepEqual(acquired, []);
  assert.deepEqual((await call('GET', '/api/status')).body.data.rpcConsole, { enabled: false });
});

test('switched on, reads go through and changes are refused before any session is opened', async () => {
  const { call, session, acquired } = await startApp({ rpcConsole: true });
  assert.deepEqual((await call('GET', '/api/status')).body.data.rpcConsole, { enabled: true });
  const write = await call('POST', `/api/nvrs/${CPPLUS.id}/rpc`, { method: 'configManager.setConfig', params: { name: 'General' } });
  assert.equal(write.status, 409);
  assert.equal(write.body.code, 'NOT_SUPPORTED');
  assert.equal(write.body.error, NOT_OBSERVED_REASON);
  assert.deepEqual(acquired, []);
  const read = await call('POST', `/api/nvrs/${CPPLUS.id}/rpc`, { method: 'magicBox.getDeviceType' });
  assert.equal(read.status, 200);
  assert.equal(read.body.data.reply.result, true);
  assert.deepEqual(session.sent.map((s) => s.method), ['magicBox.getDeviceType']);
  assert.equal((await call('POST', `/api/nvrs/${CPPLUS.id}/rpc`, { method: 'bad method!' })).status, 400);
});

test('the Diagnostics page shows the console only when the server offers it', async () => {
  const { rpcConsoleEnabled } = await import('../public/js/diag-tools.js');
  assert.equal(rpcConsoleEnabled({ rpcConsole: { enabled: true } }), true);
  assert.equal(rpcConsoleEnabled({ rpcConsole: { enabled: false } }), false);
  assert.equal(rpcConsoleEnabled({}), false);
  assert.equal(rpcConsoleEnabled(null), false);
});
