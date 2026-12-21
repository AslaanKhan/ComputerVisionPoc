// CP Plus recorder health and settings, read only. Every request is one the recorder's own web
// page was seen sending (method and parameters as observed, investigation/webui-capture), or one
// already proven on the link (camera list, log.*, device info). No setConfig, nothing else: the
// answers are parsed defensively in cpplus-settings-parse.js and secrets are never copied.
// Reads go one at a time; when the recorder stops answering, the rest is not asked.
import { cpplusDriver } from './cpplus.js';
import { cpplusEvents } from '../events/search.js';
import { IsapiError } from '../isapi/client.js';
import {
  parseDisks, parseEncoding, parseGroups, parseImage, parseMotion, parseNetwork, parseOverlays,
  parseRecordPlan, parseRemoteAccess, parseStorage, parseSystem,
} from './cpplus-settings-parse.js';

export const NOT_AVAILABLE = 'Not available on this recorder.';
const DAY_SECS = 86400;
/** The log is read a little past "now", in case the recorder's clock runs ahead of this server's. */
const AHEAD_SECS = 3600;
/** Errors after which the recorder is not asked anything more in this window. */
const STOP_CODES = new Set(['UNREACHABLE', 'TIMEOUT', 'AUTH']);

/** This server's wall-clock time as clock seconds (recordings/clock.js), the recorder's clock in practice. */
export const clockNow = (now = new Date()) => Date.UTC(
  now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds(),
) / 1000;

/** The exact parameters the web page sent with each configManager.getConfig read. */
const config = (name, extra = {}) => ({ name, onlyLocal: false, ...extra });

/**
 * One read; the recorder's refusal becomes an error the section shows.
 * @param {{ rpc: Function }} session @param {string} method @param {unknown} params
 */
async function ask(session, method, params = null) {
  const reply = await session.rpc(method, params);
  if (reply?.error || reply?.result === false) throw new IsapiError('BAD_RESPONSE', NOT_AVAILABLE);
  return reply?.params ?? {};
}

const getConfig = async (session, name, extra) => (await ask(session, 'configManager.getConfig', config(name, extra))).table;

/**
 * Runs the parts in order, each into a section; stops asking once the recorder stops answering.
 * @param {Array<[string, () => Promise<unknown>]>} parts @returns {Promise<Record<string, object>>}
 */
async function readParts(parts) {
  const out = {};
  let stopped = '';
  for (const [name, read] of parts) {
    if (stopped) { out[name] = Object.freeze({ available: false, reason: `Not read: ${stopped}` }); continue; }
    try {
      out[name] = Object.freeze({ available: true, data: await read() });
    } catch (err) {
      if (STOP_CODES.has(err?.code)) stopped = err.message;
      out[name] = Object.freeze({ available: false, reason: err?.code === 'BAD_RESPONSE' ? NOT_AVAILABLE : `Could not be read: ${err?.message ?? err}` });
    }
  }
  return Object.freeze(out);
}

/** The parts of the recorder window, in the order they are asked. */
function recorderParts(session, now) {
  const to = clockNow(now) + AHEAD_SECS;
  let overwrite = null;
  return [
    ['cameras', async () => (await cpplusDriver.listCameras(session))
      .map((c) => Object.freeze({ cameraNo: c.cameraNo, name: c.name, online: c.online }))],
    ['disks', async () => parseDisks(await ask(session, 'StorageDeviceManager.getDeviceInfos', { volume: 'InvidualPhysicalVolume' }))],
    ['system', async () => parseSystem({
      device: await cpplusDriver.testConnection(session),
      general: await getConfig(session, 'General'),
      time: await ask(session, 'global.getCurrentTime'),
    })],
    ['recorderLog', async () => {
      const found = await cpplusEvents(session, { from: to - AHEAD_SECS - DAY_SECS, to, filter: 'recorder', cameraNos: null });
      return { events: found.events, truncated: found.truncated };
    }],
    ['storage', async () => {
      const storage = parseStorage(await getConfig(session, 'StorageGroup'), await getConfig(session, 'HardDisk'));
      overwrite = storage.overwrite;
      return storage;
    }],
    ['recordSchedules', async () => parseRecordPlan(await getConfig(session, 'Record'), await getConfig(session, 'RecordMode'), { overwrite })],
    ['users', async () => parseGroups(await ask(session, 'userManager.getGroupInfoAll'))],
    ['network', async () => parseNetwork(await getConfig(session, 'Network'))],
    ['remoteAccess', async () => parseRemoteAccess({
      dvrip: await getConfig(session, 'DVRIP'),
      register: await ask(session, 'DVRIP.getAutoRegisterState', {}),
      ddns: await getConfig(session, 'DDNS').catch(() => undefined),
      email: await getConfig(session, 'Email').catch(() => undefined),
    })],
  ];
}

/**
 * @param {{ rpc: Function }} session @param {{ now?: Date }} [opts]
 * @returns {Promise<{ vendor: 'cpplus', sections: Record<string, object> }>}
 */
export async function readCpplusHealth(session, { now = new Date() } = {}) {
  return { vendor: 'cpplus', sections: await readParts(recorderParts(session, now)) };
}

/**
 * One camera's settings: streams, picture, motion detection and text on the picture.
 * @param {{ rpc: Function }} session @param {number} cameraNo  1-based (channel = cameraNo - 1)
 */
export async function readCpplusCameraSettings(session, cameraNo) {
  const channel = cameraNo - 1;
  const sections = await readParts([
    ['encoding', async () => parseEncoding(await getConfig(session, 'Encode', { onlyLocal: true, channel }))],
    ['image', async () => parseImage(
      await getConfig(session, 'VideoColor', { channel }),
      await getConfig(session, 'VideoInOptions', { channel }).catch(() => ({})),
    )],
    ['motion', async () => parseMotion(await getConfig(session, 'MotionDetect', { channel: -1 }), channel)],
    ['overlays', async () => parseOverlays(await getConfig(session, 'VideoWidget', { onlyLocal: true }), channel)],
  ]);
  return { vendor: 'cpplus', cameraNo, sections };
}
