// Fake recorders for the settings-change tests: an in-memory CP Plus that answers configManager
// like the real one did in the save-unchanged capture, and an in-memory Hikvision ISAPI client.
// Nothing here reaches a real recorder.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSettingsChangeService } from '../../src/settings-change/index.js';
import { IsapiError } from '../../src/isapi/client.js';

export const NVR = Object.freeze({ id: 'c0ffee01', name: 'Office' });

/**
 * A CP Plus recorder in memory. `keepOld`: tables it accepts but does not change; `drop`: tables
 * whose write cuts the link; `lag`: { table: n } tables that, like the real recorder's picture
 * settings, still read as before for n reads after a write, and drop a write of that old
 * document meanwhile (the real one kept the new value when the app tried to put the old one back).
 */
export function fakeCpplus({ keepOld = new Set(), drop = new Set(), refuse = new Set(), serial = 'CP-SERIAL-1', lag = {} } = {}) {
  const tables = {
    General: { MachineName: 'Office NVR', LocalNo: 8 },
    StorageGroup: [{ FileHoldTime: 0, Name: 'ReadWrite', OverWrite: true }],
    HardDisk: { SleepEnable: true },
    Record: [{ PreRecord: 4 }, { PreRecord: 4 }],
    RecordMode: [{ Mode: 0 }, { Mode: 0 }],
    Email: { Enable: false, Password: 'mail-secret' },
    ChannelTitle: [{ Name: 'Gate' }, { Name: 'Yard' }],
    VideoWidget: [{ ChannelTitle: { EncodeBlend: true }, TimeTitle: { EncodeBlend: true } }, { ChannelTitle: { EncodeBlend: true }, TimeTitle: { EncodeBlend: false } }],
    MotionDetect: [{ Enable: true, Level: 3 }, { Enable: false, Level: 3 }],
    DDNS: [{ Protocol: 'CP Plus DDNS', Enable: false }],
    DVRIP: { TCPPort: 25001, RegisterServer: { Enable: true, Servers: [{ Address: '203.0.113.7', Port: 7000 }] } },
    Network: { DefaultInterface: 'eth0', eth0: { IPAddress: '192.0.2.10', DefaultGateway: '192.0.2.1', DhcpEnable: false } },
  };
  const perChannel = {
    VideoColor: [[{ Brightness: 50, Contrast: 50, Saturation: 50 }, { Brightness: 50, Contrast: 50, Saturation: 50 }], [{ Brightness: 40, Contrast: 50, Saturation: 50 }, { Brightness: 40, Contrast: 50, Saturation: 50 }]],
    VideoInOptions: [{ DayNightColor: 1 }, { DayNightColor: 1 }],
    Encode: [{ MainFormat: [{ Video: { FPS: 15, BitRate: 1024 } }], ExtraFormat: [{ Video: { FPS: 25, BitRate: 512 } }] }, { MainFormat: [{ Video: { FPS: 15, BitRate: 1024 } }], ExtraFormat: [{ Video: { FPS: 25, BitRate: 512 } }] }],
  };
  const state = { calls: [], down: 0, serial, stale: new Map() };
  const staleKey = (name, params) => `${name}:${params.channel ?? ''}`;
  const session = {
    rpc: async (method, params) => {
      state.calls.push([method, structuredClone(params)]);
      if (state.down > 0) { state.down -= 1; throw new IsapiError('UNREACHABLE', 'Session is closed.'); }
      if (method === 'magicBox.getSerialNo') return { result: true, params: { sn: state.serial } };
      const { name } = params;
      const stale = state.stale.get(staleKey(name, params));
      if (method === 'configManager.getConfig') {
        if (stale?.reads > 0) { stale.reads -= 1; return { result: true, params: { table: structuredClone(stale.table) } }; }
        const table = name in perChannel ? perChannel[name][params.channel] : tables[name];
        return { result: true, params: { table: structuredClone(table) } };
      }
      if (refuse.has(name)) return { result: false, error: { code: 268959743, message: 'refused' } };
      if (stale?.reads > 0 && JSON.stringify(params.table) === JSON.stringify(stale.table)) return { result: true, params: { options: null } };
      if (lag[name] && method === 'configManager.setConfig') {
        const before = name in perChannel ? perChannel[name][params.channel] : tables[name];
        state.stale.set(staleKey(name, params), { reads: lag[name], table: structuredClone(before) });
      }
      if (method === 'configManager.setConfig' && !keepOld.has(name)) {
        if (name in perChannel) perChannel[name][params.channel] = structuredClone(params.table);
        else tables[name] = structuredClone(params.table);
      }
      if (method === 'configManager.setChannelConfig') tables[name][params.channels[0]] = structuredClone(params.table[0]);
      if (drop.has(name)) { state.down = 3; throw new IsapiError('UNREACHABLE', 'Session is closed.'); }
      return { result: true, params: { options: null } };
    },
  };
  return { session, tables, perChannel, state };
}

/** A Hikvision ISAPI client in memory. */
export function fakeHikvision() {
  const docs = new Map([
    ['/ISAPI/System/deviceInfo', '<?xml version="1.0" encoding="UTF-8"?>\n<DeviceInfo version="2.0" xmlns="http://www.hikvision.com/ver20/XMLSchema"><deviceName>Office</deviceName><model>DS-7608</model><serialNumber>HK-SERIAL-1</serialNumber></DeviceInfo>'],
    ['/ISAPI/System/Video/inputs/channels/2/motionDetection', '<MotionDetection xmlns="http://www.hikvision.com/ver20/XMLSchema"><enabled>false</enabled><MotionDetectionLayout><sensitivityLevel>60</sensitivityLevel></MotionDetectionLayout></MotionDetection>'],
    ['/ISAPI/System/Network/interfaces/1', '<NetworkInterface><id>1</id><IPAddress><ipVersion>v4</ipVersion><addressingType>static</addressingType><ipAddress>192.0.2.20</ipAddress><DefaultGateway><ipAddress>192.0.2.1</ipAddress></DefaultGateway></IPAddress></NetworkInterface>'],
  ]);
  const puts = [];
  const client = {
    get: async (p) => {
      if (!docs.has(p)) throw new IsapiError('NOT_FOUND', undefined, 404);
      return { status: 200, body: docs.get(p) };
    },
    put: async (p, xml) => {
      puts.push([p, xml]);
      docs.set(p, xml);
      return { status: 200, body: '<ResponseStatus><statusCode>1</statusCode><statusString>OK</statusString></ResponseStatus>' };
    },
  };
  return { client, docs, puts };
}

/** The engine's waits take no real time (one turn of the event loop), so load never decides an outcome. */
export const noWait = () => new Promise((r) => setImmediate(r));

export async function serviceFor(brand, client, { cpplusWrites = true, engine = {} } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-settings-'));
  const service = { settingsBrand: () => brand, settingsClient: async () => ({ brand, client }) };
  const changes = createSettingsChangeService({ service, dir, cpplusWrites, engine: { sleep: noWait, pollMs: 5, settleMs: 1, ...engine } });
  return { changes, dir };
}

/** Polls `check` until it gives a value; `ms` is only an upper bound for a hung test. */
export const until = async (check, ms = 30_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('timed out');
};
