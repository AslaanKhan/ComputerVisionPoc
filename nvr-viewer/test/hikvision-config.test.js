import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IsapiError } from '../src/isapi/client.js';
import { escapeXml, removeLeaf, setLeaf } from '../src/isapi/xml-edit.js';
import {
  advanceLocalTime, applyNtpServerPatch, createHikvisionConfig, describeTimeZone,
} from '../src/drivers/hikvision-config.js';
import { applyHikCameraPatch, checkPutReply, hikCameraView, parseProxyChannels } from '../src/drivers/hikvision-cameras.js';
import { hikvisionDriver } from '../src/drivers/hikvision.js';
import { validateCameraPatch } from '../src/web/validate-camera.js';

// Shapes recorded from a DS-7632NI-K2 (firmware V4.31) over ISUP; names and addresses changed.
const NS = 'version="1.0" xmlns="http://www.hikvision.com/ver20/XMLSchema"';
const channel = (id, name, ip, extra = '') => `<InputProxyChannel ${NS}>
<id>${id}</id>
<name>${name}</name>
<sourceInputPortDescriptor>
<proxyProtocol>HIKVISION</proxyProtocol>
<addressingFormatType>ipaddress</addressingFormatType>
<ipAddress>${ip}</ipAddress>
<managePortNo>8000</managePortNo>
<srcInputPort>1</srcInputPort>
<userName>admin</userName>
<streamType>auto</streamType>
<deviceID></deviceID>
</sourceInputPortDescriptor>
${extra}</InputProxyChannel>`;
const CH1 = channel(1, 'Lobby', '192.168.3.5', '<enableTiming>true</enableTiming>\n<devIndex>c12d1453-72c0</devIndex>\n');
const CH2 = channel(2, 'Gate', '192.168.3.11');
const CH3 = channel(3, 'Store', '192.168.3.11');
const LIST = `<?xml version="1.0" encoding="UTF-8"?>\n<InputProxyChannelList ${NS} size="3">\n${CH1}\n${CH2}\n${CH3}\n</InputProxyChannelList>`;
const STATUS = `<InputProxyChannelStatusList ${NS}>
<InputProxyChannelStatus><id>1</id><online>true</online></InputProxyChannelStatus>
<InputProxyChannelStatus><id>2</id><online>false</online></InputProxyChannelStatus>
</InputProxyChannelStatusList>`;
const DEVICE = `<?xml version="1.0" encoding="UTF-8"?>\n<DeviceInfo ${NS}>\n<deviceName>Network Video Recorder</deviceName>\n<deviceID>48443</deviceID>\n<model>DS-7632NI-K2</model>\n<serialNumber>DS-7632NI-K20123</serialNumber>\n</DeviceInfo>`;
const TIME = `<Time ${NS}>\n<timeMode>NTP</timeMode>\n<localTime>2026-12-19T18:30:24+05:30</localTime>\n<timeZone>CST-5:30:00</timeZone>\n</Time>`;
const NTP = `<NTPServer ${NS}>\n<id>1</id>\n<addressingFormatType>ipaddress</addressingFormatType>\n<ipAddress>40.81.94.65</ipAddress>\n<portNo>123</portNo>\n<synchronizeInterval>60</synchronizeInterval>\n</NTPServer>`;
const VIDEO_INPUT = `<VideoInputChannel ${NS}><id>1</id><inputPort>1</inputPort><name>Analog 1</name></VideoInputChannel>`;
const OK = `<ResponseStatus ${NS}><requestURL>/x</requestURL><statusCode>1</statusCode><statusString>OK</statusString><subStatusCode>ok</subStatusCode></ResponseStatus>`;

const P = {
  list: '/ISAPI/ContentMgmt/InputProxy/channels',
  status: '/ISAPI/ContentMgmt/InputProxy/channels/status',
  ch: (n) => `/ISAPI/ContentMgmt/InputProxy/channels/${n}`,
  device: '/ISAPI/System/deviceInfo',
  time: '/ISAPI/System/time',
  ntp: '/ISAPI/System/time/ntpServers/1',
  input: (n) => `/ISAPI/System/Video/inputs/channels/${n}`,
};

/**
 * Fake ISAPI client: GETs answer from `docs`, PUTs are recorded and (unless `ignorePuts`)
 * stored, so a read-back sees the change. A PUT of one channel also updates the list.
 */
function fakeClient(docs, { ignorePuts = false, putReply = OK } = {}) {
  const state = { ...docs };
  const puts = [];
  return {
    puts,
    get: async (path) => {
      if (state[path] === undefined) throw new IsapiError('NOT_FOUND');
      return { status: 200, body: Buffer.from(state[path]) };
    },
    put: async (path, xml) => {
      puts.push({ path, xml });
      if (!ignorePuts) {
        state[path] = xml;
        const m = /\/InputProxy\/channels\/(\d+)$/.exec(path);
        if (m && state[P.list]) {
          const ids = parseProxyChannels(state[P.list]).map((c) => Number(c.id));
          const parts = ids.map((id) => (String(id) === m[1] ? xml : state[P.ch(id)] ?? ''));
          state[P.list] = `<InputProxyChannelList ${NS}>${parts.join('')}</InputProxyChannelList>`;
        }
      }
      return { status: 200, body: Buffer.from(putReply) };
    },
  };
}

const allChannels = () => ({ [P.list]: LIST, [P.status]: STATUS, [P.ch(1)]: CH1, [P.ch(2)]: CH2, [P.ch(3)]: CH3 });

test('xml-edit changes one leaf, escapes the value and keeps everything else', () => {
  const out = setLeaf(CH1, ['name'], 'Back <door> & "yard"');
  assert.match(out, /<name>Back &lt;door&gt; &amp; &quot;yard&quot;<\/name>/);
  assert.equal(out.replace(/<name>[^<]*<\/name>/, ''), CH1.replace(/<name>[^<]*<\/name>/, ''));
  const nested = setLeaf(CH1, ['sourceInputPortDescriptor', 'password'], 'pw', { after: 'userName' });
  assert.match(nested, /<userName>admin<\/userName><password>pw<\/password>/);
  assert.match(setLeaf(CH1, ['sourceInputPortDescriptor', 'deviceID'], 'x'), /<deviceID>x<\/deviceID>/);
  assert.doesNotMatch(removeLeaf(NTP, ['ipAddress']), /ipAddress/);
  assert.equal(removeLeaf(NTP, ['hostName']), NTP);
  assert.throws(() => setLeaf(CH1, ['nope', 'x'], 1), /not found/);
  assert.equal(escapeXml(`'a'`), '&apos;a&apos;');
});

test('getCameraConfigs maps InputProxy channels to the CP Plus view shape, never with a password', async () => {
  const config = createHikvisionConfig();
  const cams = await config.getCameraConfigs(fakeClient(allChannels()));
  assert.deepEqual(cams.map((c) => c.channel), [1, 2, 3]);
  const [one, two, three] = cams;
  assert.equal(one.address, '192.168.3.5');
  assert.equal(one.port, 8000);
  assert.equal(one.protocol, 'HIKVISION');
  assert.equal(one.username, 'admin');
  assert.equal(one.deviceId, 'c12d1453-72c0');
  assert.equal(one.online, true);
  assert.equal(two.online, false);
  assert.equal(three.online, null);
  assert.equal(one.passwordOptional, true);
  assert.equal(one.canToggle, false);
  assert.ok(one.protocols.includes('ONVIF'));
  assert.match(two.issues.join(' '), /channel 3/);
  assert.ok(!JSON.stringify(cams).toLowerCase().includes('password"'));
});

test('getCameraConfigs works without the status list', async () => {
  const { [P.status]: _gone, ...docs } = allChannels();
  const cams = await createHikvisionConfig().getCameraConfigs(fakeClient(docs));
  assert.equal(cams[0].online, null);
});

test('applyHikCameraPatch never writes back a password the recorder sent', () => {
  const withEcho = CH1.replace(/(<userName>[^<]*<\/userName>)/, '$1<password>******</password>');
  assert.ok(withEcho.includes('<password>******</password>'), 'fixture has an echoed password');
  const out = applyHikCameraPatch(withEcho, { port: 8001, password: '' });
  assert.ok(!out.includes('<password>'), out);
  assert.ok(applyHikCameraPatch(withEcho, { password: 'New-pass1' }).includes('<password>New-pass1</password>'));
});

test('applyHikCameraPatch writes only changed fields; a blank password keeps the stored one', () => {
  const kept = applyHikCameraPatch(CH1, { address: '192.168.3.40', port: 8001, password: '' });
  assert.match(kept, /<ipAddress>192\.168\.3\.40<\/ipAddress>/);
  assert.match(kept, /<managePortNo>8001<\/managePortNo>/);
  assert.doesNotMatch(kept, /<password>/);
  assert.match(kept, /<devIndex>c12d1453-72c0<\/devIndex>/);
  const named = applyHikCameraPatch(CH1, { address: 'cam.local', username: 'viewer', password: 'S3cret!x', protocol: 'ONVIF' });
  assert.match(named, /<addressingFormatType>hostname<\/addressingFormatType><hostName>cam\.local<\/hostName>/);
  assert.doesNotMatch(named, /<ipAddress>/);
  assert.match(named, /<userName>viewer<\/userName><password>S3cret!x<\/password>/);
  assert.match(named, /<proxyProtocol>ONVIF<\/proxyProtocol>/);
});

test('setCameraConfig PUTs one channel, reads it back and never returns the password', async () => {
  const client = fakeClient(allChannels());
  const after = await createHikvisionConfig().setCameraConfig(client, 2, { address: '192.168.3.12', password: 'S3cret!x', enabled: true });
  assert.equal(client.puts.length, 1);
  assert.equal(client.puts[0].path, P.ch(2));
  assert.match(client.puts[0].xml, /<ipAddress>192\.168\.3\.12<\/ipAddress>/);
  assert.equal(after.address, '192.168.3.12');
  assert.ok(!JSON.stringify(after).includes('S3cret'));
});

test('setCameraConfig reports fields the recorder did not apply', async () => {
  const client = fakeClient(allChannels(), { ignorePuts: true });
  await assert.rejects(
    createHikvisionConfig().setCameraConfig(client, 1, { port: 9000 }),
    (err) => err.code === 'NOT_APPLIED' && /port/.test(err.message),
  );
});

test('setCameraConfig refuses switching a channel off, foreign protocols and missing channels', async () => {
  const config = createHikvisionConfig();
  const client = fakeClient(allChannels());
  await assert.rejects(config.setCameraConfig(client, 1, { enabled: false }), (err) => err.code === 'BAD_REQUEST');
  await assert.rejects(config.setCameraConfig(client, 1, { protocol: 'CPPLUS' }), (err) => err.code === 'BAD_REQUEST');
  await assert.rejects(config.setCameraConfig(client, 9, { port: 8000 }), (err) => err.code === 'NOT_FOUND' && /no IP camera/.test(err.message));
  assert.equal(client.puts.length, 0);
});

test('a ResponseStatus refusal inside a 200 reply becomes an error', async () => {
  const refuse = `<ResponseStatus ${NS}><statusCode>6</statusCode><statusString>Invalid Content</statusString><subStatusCode>badParameters</subStatusCode></ResponseStatus>`;
  assert.throws(() => checkPutReply({ body: Buffer.from(refuse) }), /badParameters/);
  assert.doesNotThrow(() => checkPutReply({ body: Buffer.from(OK) }));
  assert.doesNotThrow(() => checkPutReply({ body: Buffer.from('') }));
  const client = fakeClient(allChannels(), { putReply: refuse });
  await assert.rejects(createHikvisionConfig().renameCamera(client, 1, 'New'), (err) => err.code === 'BAD_RESPONSE');
});

test('renameCamera edits <name> of an IP channel and keeps the rest of the document', async () => {
  const client = fakeClient(allChannels());
  await createHikvisionConfig().renameCamera(client, 1, 'Front & back');
  assert.equal(client.puts.length, 1);
  assert.equal(client.puts[0].path, P.ch(1));
  assert.equal(client.puts[0].xml, CH1.replace('<name>Lobby</name>', '<name>Front &amp; back</name>'));
});

test('renameCamera falls back to the video input for a local channel, and skips unchanged names', async () => {
  const client = fakeClient({ [P.input(1)]: VIDEO_INPUT });
  const config = createHikvisionConfig();
  await config.renameCamera(client, 1, 'Analog 1');
  assert.equal(client.puts.length, 0);
  await config.renameCamera(client, 1, 'Yard');
  assert.equal(client.puts[0].path, P.input(1));
  assert.match(client.puts[0].xml, /<name>Yard<\/name>/);
  await assert.rejects(config.renameCamera(client, 7, 'X'), (err) => err.code === 'NOT_FOUND');
});

test('getSettings returns the CP Plus shape from deviceInfo, time and the NTP server', async () => {
  const s = await createHikvisionConfig().getSettings(fakeClient({ [P.device]: DEVICE, [P.time]: TIME, [P.ntp]: NTP }));
  assert.deepEqual(s, {
    deviceName: 'Network Video Recorder',
    ntp: { enable: true, address: '40.81.94.65', port: 123, updatePeriod: 60, timeZoneDesc: 'UTC+05:30' },
  });
});

test('getSettings copes with a device that has no NTP server document', async () => {
  const s = await createHikvisionConfig().getSettings(fakeClient({ [P.device]: DEVICE }));
  assert.equal(s.ntp.enable, false);
  assert.equal(s.ntp.port, 123);
  assert.equal(s.ntp.address, '');
});

test('setSettings writes only what changed', async () => {
  const client = fakeClient({ [P.device]: DEVICE, [P.time]: TIME, [P.ntp]: NTP });
  const same = await createHikvisionConfig().setSettings(client, {
    deviceName: 'Network Video Recorder', ntp: { enable: true, address: '40.81.94.65', port: 123, updatePeriod: 60 },
  });
  assert.deepEqual(same.applied, []);
  assert.equal(client.puts.length, 0);
});

test('setSettings renames the device and moves NTP to a host name', async () => {
  const client = fakeClient({ [P.device]: DEVICE, [P.time]: TIME, [P.ntp]: NTP });
  const res = await createHikvisionConfig().setSettings(client, {
    deviceName: 'Office NVR', ntp: { enable: true, address: 'pool.ntp.org', port: 123, updatePeriod: 30 },
  });
  assert.deepEqual(res.applied, ['deviceName', 'ntp']);
  assert.deepEqual(client.puts.map((p) => p.path), [P.device, P.ntp]);
  assert.match(client.puts[0].xml, /<deviceName>Office NVR<\/deviceName>/);
  assert.match(client.puts[0].xml, /<serialNumber>DS-7632NI-K20123<\/serialNumber>/);
  const ntp = client.puts[1].xml;
  assert.match(ntp, /<addressingFormatType>hostname<\/addressingFormatType><hostName>pool\.ntp\.org<\/hostName>/);
  assert.doesNotMatch(ntp, /<ipAddress>/);
  assert.match(ntp, /<synchronizeInterval>30<\/synchronizeInterval>/);
});

test('setSettings switches the clock to manual without setting it back', async () => {
  let t = 1000;
  const client = fakeClient({ [P.device]: DEVICE, [P.time]: TIME, [P.ntp]: NTP });
  const config = createHikvisionConfig({ now: () => { t += 1500; return t; } });
  const res = await config.setSettings(client, { ntp: { enable: false } });
  assert.deepEqual(res.applied, ['ntp']);
  assert.equal(client.puts[0].path, P.time);
  assert.match(client.puts[0].xml, /<timeMode>manual<\/timeMode>/);
  assert.match(client.puts[0].xml, /<localTime>2026-12-19T18:30:25\+05:30<\/localTime>/);
  assert.match(client.puts[0].xml, /<timeZone>CST-5:30:00<\/timeZone>/);
});

test('time helpers: POSIX zones and advancing a local time', () => {
  assert.equal(describeTimeZone('CST-5:30:00'), 'UTC+05:30');
  assert.equal(describeTimeZone('EST+5:00:00EDT,M3.2.0'), 'UTC-05:00');
  assert.equal(describeTimeZone('weird'), 'weird');
  assert.equal(advanceLocalTime('2026-12-31T23:59:59Z', 2000), '2027-01-01T00:00:01Z');
  assert.equal(advanceLocalTime('2026-12-19T10:00:00', 0), '2026-12-19T10:00:00');
  assert.equal(advanceLocalTime('garbage', 5), 'garbage');
  assert.equal(applyNtpServerPatch(NTP, { address: '40.81.94.65', port: 123, updatePeriod: 60 }, { port: 123 }), null);
});

test('the Hikvision driver offers rename, settings and camera management, but no LAN search', () => {
  for (const name of ['renameCamera', 'getSettings', 'setSettings', 'getCameraConfigs', 'setCameraConfig']) {
    assert.equal(typeof hikvisionDriver[name], 'function', name);
  }
  assert.equal(hikvisionDriver.supportsSettings, true);
  assert.equal(hikvisionDriver.searchCameras, undefined);
  assert.equal(hikCameraView({ id: '4' }).address, '');
});

test('validateCameraPatch accepts Hikvision protocols too', () => {
  assert.deepEqual(validateCameraPatch({ protocol: 'HIKVISION' }).value, { protocol: 'HIKVISION' });
  assert.deepEqual(validateCameraPatch({ protocol: 'ONVIF' }).value, { protocol: 'ONVIF' });
  assert.match(validateCameraPatch({ protocol: 'SONY' }).error, /Protocol/);
});

test('the service offers settings and cameras for a Hikvision recorder reached over ISUP', async () => {
  const { createNvrService } = await import('../src/nvr-service.js');
  const client = fakeClient({ [P.device]: DEVICE, [P.time]: TIME, [P.ntp]: NTP, ...allChannels() });
  const noDirect = () => { throw new Error('must not dial a remote recorder directly'); };
  const service = createNvrService({
    clientFactory: noDirect,
    cpplus: { registeredSession: () => null, acquire: noDirect, openOnce: noDirect, release() {}, dropSession: () => 'session' },
    isup: { enabled: true, isConnected: async () => true, clientFor: () => client, liveSource: () => '' },
  });
  const nvr = { id: '1a2b3c4d', updatedAt: 't1', host: '', vendor: 'hikvision', registrationId: 'J13218363' };
  assert.equal((await service.getSettings(nvr)).deviceName, 'Network Video Recorder');
  assert.equal((await service.getCameraConfigs(nvr)).length, 3);
  await assert.rejects(service.searchCameras(nvr), (err) => err.code === 'NOT_FOUND');
});
