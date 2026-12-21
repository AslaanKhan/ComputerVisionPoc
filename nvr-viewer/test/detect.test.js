import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { IsapiError } from '../src/isapi/client.js';
import { createNvrService } from '../src/nvr-service.js';
import {
  brandFromResponse, chooseMethod, fingerprintWeb, probePort, probeRecorderPorts, webPortOf,
} from '../src/detect/probe.js';
import { orderByHint } from '../src/detect/auto.js';
import { closedPort } from './helpers/mock-nvr.js';

const INPUT = Object.freeze({
  host: '192.168.1.50', httpPort: 80, rtspPort: 554, sdkPort: 25001, useHttps: false,
  vendor: 'auto', registrationId: '', username: 'admin', password: 'p',
});
const HIK_INFO = '<DeviceInfo><deviceName>Shop NVR</deviceName><model>DS-7608NI</model></DeviceInfo>';
const HIK_INPUTS = `<InputProxyChannelList>${[1, 2].map((id) => `<InputProxyChannel><id>${id}</id><name>Cam ${id}</name>
  <sourceInputPortDescriptor><ipAddress>10.0.0.${id}</ipAddress></sourceInputPortDescriptor></InputProxyChannel>`).join('')}</InputProxyChannelList>`;

/** A fake web client answering paths with bodies or error codes, counting requests. */
function fakeClient(answers) {
  const asked = [];
  const answer = (path) => {
    asked.push(path);
    const found = answers[path];
    if (found === undefined) throw new IsapiError('NOT_FOUND');
    if (/^[A-Z_]+$/.test(found)) throw new IsapiError(found);
    return { body: Buffer.from(found) };
  };
  return { asked, client: { get: async (path) => answer(path), postJson: async (path) => answer(path) } };
}

/** A fake private-protocol session plus a manager that counts login attempts. */
function fakeCpplus({ loginError = null, registered = null } = {}) {
  const replies = {
    'magicBox.getDeviceType': { type: 'CP-UVR-0801E1' },
    'magicBox.getMachineName': { name: 'Back office' },
    'magicBox.getSerialNo': { sn: 'SN1' },
    'configManager.getConfig': { table: [{}, {}, {}] },
    'LogicDeviceManager.getCameraState': { states: [{ channel: 0, connectionState: 'Connected' }, { channel: 1, connectionState: 'Empty' }, { channel: 2, connectionState: 'Connected' }] },
  };
  const session = { closed: 0, rpc: async (method) => ({ params: replies[method] ?? {} }), close() { session.closed += 1; } };
  const manager = {
    logins: 0,
    registeredSession: (id) => (registered && id === registered ? session : null),
    async openOnce() {
      manager.logins += 1;
      if (loginError) throw new IsapiError(loginError);
      return session;
    },
  };
  return { manager, session };
}

/** A service with stubbed port checks, brand guess, web client and private-protocol manager. */
function setup({ web = true, sdk = false, answers = {}, hint = null, cpplus = fakeCpplus() } = {}) {
  const probes = [];
  const fingerprints = [];
  const { client, asked } = fakeClient(answers);
  const service = createNvrService({
    clientFactory: () => client,
    cpplus: cpplus.manager,
    probe: async (host, port, timeoutMs) => { probes.push({ host, port, timeoutMs }); return port === 25001 ? sdk : web; },
    fingerprint: async () => { fingerprints.push(1); return hint; },
  });
  return { service, asked, probes, fingerprints, cpplus };
}

test('chooseMethod prefers the web port, then the private-protocol port, else none', () => {
  assert.equal(chooseMethod({ web: true, sdk: true }), 'web');
  assert.equal(chooseMethod({ web: true, sdk: false }), 'web');
  assert.equal(chooseMethod({ web: false, sdk: true }), 'sdk');
  assert.equal(chooseMethod({ web: false, sdk: false }), 'none');
});

test('webPortOf uses 443 when HTTPS is ticked but the port was left at 80', () => {
  assert.equal(webPortOf({ httpPort: 80, useHttps: false }), 80);
  assert.equal(webPortOf({ httpPort: 80, useHttps: true }), 443);
  assert.equal(webPortOf({ httpPort: 8443, useHttps: true }), 8443);
  assert.equal(webPortOf({}), 80);
});

test('probeRecorderPorts checks both ports in parallel with a short timeout', async () => {
  const seen = [];
  const probe = async (host, port, timeoutMs) => { seen.push([host, port, timeoutMs]); return port === 25001; };
  const ports = await probeRecorderPorts({ ...INPUT, sdkPort: undefined }, { probe });
  assert.deepEqual(ports, { webPort: 80, sdkPort: 25001, web: false, sdk: true });
  assert.deepEqual(seen.map((s) => s[1]), [80, 25001]);
  assert.ok(seen.every((s) => s[0] === INPUT.host && s[2] <= 3000));
});

test('probePort: true for a listening port, false for a closed one, never throws', async () => {
  const listener = net.createServer((s) => s.destroy());
  await new Promise((r) => listener.listen(0, '127.0.0.1', r));
  try {
    assert.equal(await probePort('127.0.0.1', listener.address().port, 1000), true);
    assert.equal(await probePort('127.0.0.1', await closedPort(), 1000), false);
  } finally {
    await new Promise((r) => listener.close(r));
  }
});

test('brandFromResponse reads the login challenge and server header without logging in', () => {
  const challenge = (realm) => ({ status: 401, headers: {}, rawHeaders: ['WWW-Authenticate', `Digest realm="${realm}", nonce="n", qop="auth"`] });
  assert.equal(brandFromResponse(challenge('Login to 6J0A1B2PAZ')), 'dahua');
  assert.equal(brandFromResponse(challenge('DS-7608NI')), 'hikvision');
  assert.equal(brandFromResponse(challenge('IP Camera(AA0000)')), 'hikvision');
  assert.equal(brandFromResponse({ status: 401, headers: { server: 'App-webs/' }, rawHeaders: [] }), 'hikvision');
  assert.equal(brandFromResponse({ status: 404, headers: {}, rawHeaders: [] }), 'dahua');
  assert.equal(brandFromResponse(challenge('something else')), null);
});

test('fingerprintWeb sends no credentials and never throws', async () => {
  const sent = [];
  const request = async (opts) => { sent.push(opts); return { status: 401, headers: {}, rawHeaders: ['WWW-Authenticate', 'Digest realm="Login to X", nonce="n"'] }; };
  assert.equal(await fingerprintWeb(INPUT, { request }), 'dahua');
  assert.equal(sent[0].headers, undefined, 'no Authorization header');
  assert.equal(sent[0].url, 'http://192.168.1.50:80/ISAPI/System/deviceInfo');
  assert.equal(await fingerprintWeb(INPUT, { request: async () => { throw new Error('down'); } }), null);
});

test('orderByHint puts the guessed brand first', () => {
  const drivers = [{ id: 'hikvision' }, { id: 'dahua' }];
  assert.deepEqual(orderByHint(drivers, 'dahua').map((d) => d.id), ['dahua', 'hikvision']);
  assert.deepEqual(orderByHint(drivers, null).map((d) => d.id), ['hikvision', 'dahua']);
});

test('auto: nothing open -> plain unreachable message, no login at all', async () => {
  const { service, asked, cpplus, fingerprints } = setup({ web: false, sdk: false });
  await assert.rejects(service.testConnection(INPUT), (err) => err.code === 'UNREACHABLE'
    && err.message === "Couldn't reach a recorder or camera at 192.168.1.50. Check the address and that this computer is on the same network.");
  assert.equal(asked.length, 0);
  assert.equal(fingerprints.length, 0);
  assert.equal(cpplus.manager.logins, 0);
});

test('auto: web port open -> web login, with vendor, name, model and camera count', async () => {
  const { service, cpplus } = setup({
    sdk: true,
    answers: { '/ISAPI/System/deviceInfo': HIK_INFO, '/ISAPI/ContentMgmt/InputProxy/channels': HIK_INPUTS },
  });
  const info = await service.testConnection(INPUT);
  assert.equal(info.vendor, 'hikvision');
  assert.equal(info.deviceName, 'Shop NVR');
  assert.equal(info.model, 'DS-7608NI');
  assert.equal(info.cameraCount, 2);
  assert.equal(info.httpPort, 80);
  assert.equal(cpplus.manager.logins, 0, 'the private protocol is not touched');
});

test('auto: the brand guess decides which web API is asked first', async () => {
  const { service, asked } = setup({ hint: 'dahua', answers: { '/cgi-bin/magicBox.cgi?action=getSystemInfo': 'deviceType=NVR\r\nserialNumber=1\r\n' } });
  const info = await service.testConnection(INPUT);
  assert.equal(info.vendor, 'dahua');
  assert.equal(asked[0], '/cgi-bin/magicBox.cgi?action=getSystemInfo');
  assert.ok(!asked.includes('/ISAPI/System/deviceInfo'), 'Hikvision API never asked');
  assert.equal(info.cameraCount, null, 'no cameras readable -> null, not an error');
});

test('auto: a rejected password ends the test (one attempt, no other method)', async () => {
  const { service, asked, cpplus } = setup({ sdk: true, answers: { '/ISAPI/System/deviceInfo': 'AUTH_FAILED' } });
  await assert.rejects(service.testConnection(INPUT), (err) => err.code === 'AUTH_FAILED');
  assert.deepEqual(asked, ['/ISAPI/System/deviceInfo']);
  assert.equal(cpplus.manager.logins, 0);
});

test('auto: a refused user (403) on the web does not fall through to the private protocol', async () => {
  const { service, cpplus } = setup({ sdk: true, answers: { '/ISAPI/System/deviceInfo': 'FORBIDDEN' } });
  await assert.rejects(service.testConnection(INPUT), (err) => err.code === 'FORBIDDEN' && /isn't allowed/.test(err.message));
  assert.equal(cpplus.manager.logins, 0);
});

test('auto: a timeout on the web does not fall through to the private protocol', async () => {
  const { service, cpplus } = setup({ sdk: true, answers: { '/ISAPI/System/deviceInfo': 'TIMEOUT' } });
  await assert.rejects(service.testConnection(INPUT), (err) => err.code === 'TIMEOUT');
  assert.equal(cpplus.manager.logins, 0);
});

test('auto: only the private-protocol port open -> exactly one CP Plus login', async () => {
  const { service, asked, cpplus } = setup({ web: false, sdk: true });
  const info = await service.testConnection(INPUT);
  assert.equal(info.vendor, 'cpplus');
  assert.equal(info.deviceName, 'Back office');
  assert.equal(info.model, 'CP-UVR-0801E1');
  assert.equal(info.cameraCount, 2, 'empty channels are not counted');
  assert.equal(cpplus.manager.logins, 1);
  assert.equal(cpplus.session.closed, 1, 'the test session is closed');
  assert.equal(asked.length, 0, 'no web request');
});

test('auto: a rejected CP Plus login is not retried', async () => {
  const cpplus = fakeCpplus({ loginError: 'AUTH_FAILED' });
  const { service } = setup({ web: false, sdk: true, cpplus });
  await assert.rejects(service.testConnection(INPUT), (err) => err.code === 'AUTH_FAILED');
  assert.equal(cpplus.manager.logins, 1);
});

test('auto: web port with no recorder API falls back to one CP Plus login', async () => {
  const { service, cpplus } = setup({ sdk: true, answers: {} });
  const info = await service.testConnection(INPUT);
  assert.equal(info.vendor, 'cpplus');
  assert.equal(cpplus.manager.logins, 1);
});

test('auto: web port with no recorder API and no CP Plus port explains in plain words', async () => {
  const { service, cpplus } = setup({ sdk: false, answers: {} });
  await assert.rejects(service.testConnection(INPUT),
    (err) => err.code === 'NOT_FOUND' && /doesn't look like a recorder or camera this app supports/.test(err.message));
  assert.equal(cpplus.manager.logins, 0);
});

test('auto: a recorder already connected with its registration ID is tested over that session', async () => {
  const cpplus = fakeCpplus({ registered: 'SITE-2' });
  const { service, probes } = setup({ cpplus });
  const info = await service.testConnection({ ...INPUT, host: '', registrationId: 'SITE-2' });
  assert.equal(info.vendor, 'cpplus');
  assert.equal(probes.length, 0, 'no port checks');
  assert.equal(cpplus.manager.logins, 0, 'no new login');
  assert.equal(cpplus.session.closed, 0, 'the registered session stays open');
});

test('auto: a registration ID that has not connected yet gives a plain message', async () => {
  const { service, probes } = setup();
  await assert.rejects(service.testConnection({ ...INPUT, host: '', registrationId: 'SITE-9' }),
    (err) => err.code === 'UNREACHABLE' && /hasn't connected to this app yet/.test(err.message));
  assert.equal(probes.length, 0);
});

test('explicit vendors skip detection but still report vendor and camera count', async () => {
  const { service, probes } = setup({
    answers: { '/ISAPI/System/deviceInfo': HIK_INFO, '/ISAPI/ContentMgmt/InputProxy/channels': HIK_INPUTS },
  });
  const info = await service.testConnection({ ...INPUT, vendor: 'hikvision' });
  assert.equal(info.vendor, 'hikvision');
  assert.equal(info.cameraCount, 2);
  assert.equal(probes.length, 0);
});
