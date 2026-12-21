import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildDahuaCameras, parseCameraStates, parseChannelTitles, parseDahuaDeviceInfo, parseDahuaMac,
  parseDahuaStorage, parseDahuaTime, parseEncode, parseKeyValues, parseRemoteDevices,
} from '../src/drivers/dahua-parsers.js';
import { createApp } from '../src/app.js';
import { createStore } from '../src/store.js';
import { createNvrService } from '../src/nvr-service.js';
import { CONFIG } from '../src/config.js';
import { startMockNvr } from './helpers/mock-nvr.js';
import { JPEG_BYTES } from './helpers/fixtures.js';
import * as D from './helpers/dahua-fixtures.js';

test('key=value parsing and Dahua error bodies', () => {
  assert.equal(parseKeyValues('a=1\r\nb=x=y\r\n').get('b'), 'x=y');
  assert.throws(() => parseKeyValues(D.ERROR_BODY), /Dahua API error/);
  assert.throws(() => parseKeyValues('<html></html>'), /key=value/);
});

test('device info reads model, serial and firmware build', () => {
  const info = parseDahuaDeviceInfo(D.SYSTEM_INFO, D.SOFTWARE_VERSION);
  assert.deepEqual({ ...info }, {
    deviceName: '', model: 'CP-UNR-4K2082-V2', serialNumber: '8H0000000000000', firmwareVersion: '4.001.0000000.1.R',
    firmwareReleasedDate: 'build 2021-03-05', macAddress: '', deviceType: 'NVR',
  });
  assert.equal(parseDahuaDeviceInfo('deviceType=XVR5104\r\n', null).deviceType, 'DVR');
  const oem = parseDahuaDeviceInfo(D.SYSTEM_INFO_OEM, D.SOFTWARE_VERSION, D.DEVICE_TYPE);
  assert.equal(oem.model, 'CP-UNR-4K2041-V4', 'brand model, not the numeric code');
  assert.equal(oem.deviceType, 'NVR');
  assert.equal(oem.deviceName, 'Platform DHI-NVR2108HS-4KS3');
  assert.equal(parseDahuaDeviceInfo(D.SYSTEM_INFO_OEM, null).model, 'DHI-NVR2108HS-4KS3', 'falls back to updateSerial');
  assert.throws(() => parseDahuaDeviceInfo('foo=bar\r\n', null));
});

test('encode settings give both streams with codec, size, rate and bitrate', () => {
  const encode = parseEncode(D.ENCODE);
  assert.deepEqual({ ...encode.get(1).main }, {
    id: '101', codec: 'H.265', width: 2688, height: 1520, fps: 25, bitrateKbps: 4096, bitrateMode: 'VBR', audio: '',
  });
  assert.equal(encode.get(1).sub.id, '102');
  assert.equal(encode.get(3).main.width, 1920, 'named resolution');
  assert.equal(encode.get(3).sub.height, 360, 'WxH resolution');
});

test('cameras: only connected channels, with IP, protocol and online state; no login names', () => {
  const cameras = buildDahuaCameras({
    titles: parseChannelTitles(D.CHANNEL_TITLES), encode: parseEncode(D.ENCODE),
    remote: parseRemoteDevices(D.REMOTE_DEVICES), states: parseCameraStates(D.CAMERA_STATES),
  });
  assert.deepEqual(cameras.map((c) => [c.cameraNo, c.name, c.online]), [[1, 'Channel1', true], [2, 'Channel2', true], [3, 'Channel3', false]]);
  assert.equal(cameras[0].ipAddress, '192.168.1.108');
  assert.equal(cameras[0].protocol, 'Private');
  assert.ok(!JSON.stringify(cameras).includes('admin'));
});

test('without camera states, enabled remote devices decide; without either, all titles', () => {
  const remote = parseRemoteDevices(D.REMOTE_DEVICES);
  const titles = parseChannelTitles(D.CHANNEL_TITLES);
  const fromRemote = buildDahuaCameras({ titles, encode: new Map(), remote, states: null });
  assert.deepEqual(fromRemote.map((c) => c.cameraNo), [1, 2, 3]);
  assert.equal(fromRemote[0].online, null);
  assert.equal(fromRemote[0].main.id, '101');
  assert.equal(buildDahuaCameras({ titles, encode: new Map(), remote: new Map(), states: null }).length, 4);
  assert.throws(() => parseCameraStates('{"oops":1}'));
});

test('storage, clock and MAC address', () => {
  const [disk] = parseDahuaStorage(D.STORAGE);
  assert.equal(disk.name, 'sda');
  assert.equal(disk.healthy, true);
  assert.equal(disk.capacityBytes, 1000068874240);
  assert.equal(disk.freeBytes, 10000000000);
  const bad = parseDahuaStorage('list.info[0].Detail[0].IsError=true\r\nlist.info[0].Detail[0].TotalBytes=10\r\nlist.info[0].State=Success\r\n');
  assert.equal(bad[0].healthy, false);
  assert.equal(bad[0].status, 'error');

  const time = parseDahuaTime(D.CURRENT_TIME, D.NTP);
  assert.equal(time.localTime, '2026-12-18T18:31:05');
  assert.equal(time.mode, 'NTP');
  assert.equal(time.timeZone, 'Kolkata');
  assert.equal(time.epochMs, new Date(2026, 11, 18, 18, 31, 5).getTime());
  assert.equal(parseDahuaTime(D.CURRENT_TIME, null).mode, '');
  assert.throws(() => parseDahuaTime('result=soon\r\n', null));

  assert.equal(parseDahuaMac(D.NETWORK), '3c:ef:8c:00:00:01');
  assert.equal(parseDahuaMac('table.Network.eth1.PhysicalAddress=aa\r\n'), 'aa');
});

// ---------- End to end through the HTTP API, against a digest-protected fake CP Plus ----------
const PASSWORD = 'Cp+Plus!1';
let nvr; let server; let base;
const registered = [];

before(async () => {
  nvr = await startMockNvr({
    password: PASSWORD,
    routes: {
      '/cgi-bin/magicBox.cgi?action=getSystemInfo': { type: 'text/plain', body: D.SYSTEM_INFO },
      '/cgi-bin/magicBox.cgi?action=getSoftwareVersion': { type: 'text/plain', body: D.SOFTWARE_VERSION },
      '/cgi-bin/configManager.cgi?action=getConfig&name=ChannelTitle': { type: 'text/plain', body: D.CHANNEL_TITLES },
      '/cgi-bin/configManager.cgi?action=getConfig&name=Encode': { type: 'text/plain', body: D.ENCODE },
      '/cgi-bin/configManager.cgi?action=getConfig&name=RemoteDevice': { type: 'text/plain', body: D.REMOTE_DEVICES },
      '/cgi-bin/configManager.cgi?action=getConfig&name=Network': { type: 'text/plain', body: D.NETWORK },
      '/cgi-bin/configManager.cgi?action=getConfig&name=NTP': { type: 'text/plain', body: D.NTP },
      '/cgi-bin/api/LogicDeviceManager/getCameraState': { type: 'application/json', body: D.CAMERA_STATES },
      '/cgi-bin/storageDevice.cgi?action=getDeviceAllInfo': { type: 'text/plain', body: D.STORAGE },
      '/cgi-bin/global.cgi?action=getCurrentTime': { type: 'text/plain', body: D.CURRENT_TIME },
      '/cgi-bin/snapshot.cgi?channel=1': { type: 'image/jpeg', body: JPEG_BYTES },
      '/cgi-bin/snapshot.cgi?channel=2': { status: 400, type: 'text/plain', body: D.ERROR_BODY },
    },
  });
  const media = {
    status: () => ({ running: true, reason: '', url: '/media' }),
    target: () => null,
    registerStream: async (name, src) => { registered.push({ name, src }); return true; },
  };
  const store = await createStore(path.join(await mkdtemp(path.join(tmpdir(), 'nvr-dahua-')), 'nvrs.json'));
  server = createApp({ store, service: createNvrService({ timeoutMs: 2000 }), media, publicDir: CONFIG.publicDir, logger: { info() {}, warn() {}, error() {} } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await nvr.close();
});

const api = async (method, url, body) => {
  const res = await fetch(base + url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) });
  return { status: res.status, type: res.headers.get('content-type'), body: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.arrayBuffer() };
};

test('a CP Plus recorder is detected, listed, pictured and streamed', async () => {
  const input = { name: 'CP Plus', host: '127.0.0.1', httpPort: nvr.port, username: 'admin', password: PASSWORD };
  const tested = await api('POST', '/api/nvrs/test', input);
  assert.equal(tested.body.data.vendor, 'dahua');
  assert.equal(tested.body.data.model, 'CP-UNR-4K2082-V2');

  const { id } = (await api('POST', '/api/nvrs', input)).body.data;
  const cams = await api('GET', `/api/nvrs/${id}/cameras`);
  assert.equal(cams.status, 200);
  assert.deepEqual(cams.body.data.cameras.map((c) => c.name), ['Channel1', 'Channel2', 'Channel3']);
  assert.equal(cams.body.data.cameras[0].sub.rtspPath, '/cam/realmonitor?channel=1&subtype=1');
  assert.ok(!JSON.stringify(cams.body).includes(PASSWORD));
  const sub = registered.find((r) => r.name === `nvr_${id}_102`);
  assert.equal(sub.src[0], `rtsp://admin:${encodeURIComponent(PASSWORD)}@127.0.0.1:554/cam/realmonitor?channel=1&subtype=1`);

  const snap = await api('GET', `/api/nvrs/${id}/snapshot/102`);
  assert.equal(snap.status, 200);
  assert.equal(snap.type, 'image/jpeg');

  const overview = await api('GET', `/api/nvrs/${id}/overview`);
  assert.equal(overview.body.data.vendor, 'dahua');
  assert.equal(overview.body.data.device.macAddress, '3c:ef:8c:00:00:01');
  assert.equal(overview.body.data.disks[0].healthy, true);
  assert.equal(overview.body.data.time.timeZone, 'Kolkata');
  assert.equal(nvr.stats.failedLogins, 0, 'no rejected digest attempt at any point');
});

test('firmware that refuses snapshots says so instead of a bare HTTP 400', async () => {
  const input = { name: 'OEM', host: '127.0.0.1', httpPort: nvr.port, username: 'admin', password: PASSWORD, vendor: 'dahua' };
  const { id } = (await api('POST', '/api/nvrs', input)).body.data;
  const refused = await api('GET', `/api/nvrs/${id}/snapshot/201`);
  assert.equal(refused.status, 502);
  assert.equal(refused.body.code, 'NOT_FOUND');
  assert.match(refused.body.error, /doesn't give still pictures.*live video/);
});

test('an HTTP port that redirects to HTTPS gets a clear hint', async () => {
  const redirector = http.createServer((req, res) => { res.writeHead(302, { Location: `https://127.0.0.1:443${req.url}` }); res.end(); });
  await new Promise((r) => redirector.listen(0, '127.0.0.1', r));
  try {
    const res = await api('POST', '/api/nvrs/test', { host: '127.0.0.1', httpPort: redirector.address().port, username: 'a', password: 'b', vendor: 'dahua' });
    assert.match(res.body.error, /only answers over HTTPS.*port to 443/);
  } finally {
    await new Promise((r) => redirector.close(r));
  }
});

test('encode settings say which streams carry sound', () => {
  const body = 'table.Encode[0].MainFormat[0].AudioEnable=true\r\ntable.Encode[0].MainFormat[0].Audio.Compression=G.711A\r\n'
    + 'table.Encode[0].MainFormat[0].Video.Compression=H.264\r\ntable.Encode[0].ExtraFormat[0].AudioEnable=false\r\n'
    + 'table.Encode[0].ExtraFormat[0].Video.Compression=H.264\r\n';
  const encode = parseEncode(body);
  assert.equal(encode.get(1).main.audio, 'G.711A');
  assert.equal(encode.get(1).sub.audio, '');
});
