// Recorder configuration for Hikvision-platform devices over ISAPI, with the same method
// names and return shapes as the CP Plus driver (renameCamera, getSettings/setSettings,
// getCameraConfigs/setCameraConfig), so the browser dialogs work for both brands.
// Every write reads the document first, changes the one element, and PUTs the whole
// document back; nothing is written when the value did not change.
import { IsapiError } from '../isapi/client.js';
import { parseXml, positiveNumber, text } from '../isapi/parsers.js';
import { setLeaf, removeLeaf } from '../isapi/xml-edit.js';
import { isSoft } from './shared.js';
import { CAMERA_PATHS, putXml, readHikCameraConfigs, updateHikCameraConfig } from './hikvision-cameras.js';

export const CONFIG_PATHS = Object.freeze({
  deviceInfo: '/ISAPI/System/deviceInfo',
  time: '/ISAPI/System/time',
  ntp: '/ISAPI/System/time/ntpServers/1',
  videoInput: (n) => `/ISAPI/System/Video/inputs/channels/${n}`,
});

const DEFAULT_NTP_PORT = 123;
const DEFAULT_NTP_MINUTES = 60;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

const bodyText = (res) => (Buffer.isBuffer(res.body) ? res.body.toString('utf8') : String(res.body ?? ''));

/** GETs a document and returns its text and its parsed root element. */
async function readDoc(client, path, root) {
  const res = await client.get(path);
  const xml = bodyText(res);
  let parsed;
  try { parsed = parseXml(xml)[root]; } catch { parsed = null; }
  if (!parsed || typeof parsed !== 'object') throw new IsapiError('BAD_RESPONSE');
  return { xml, doc: parsed };
}

/** Like readDoc, but a feature the device does not offer gives null. */
const readOptional = (client, path, root) => readDoc(client, path, root).catch((err) => {
  if (isSoft(err)) return null;
  throw err;
});

/**
 * "CST-5:30:00" (POSIX style, west-positive) -> "UTC+05:30". Unknown formats are returned as is.
 * @param {string} tz @returns {string}
 */
export function describeTimeZone(tz) {
  const m = /^[A-Za-z]{3,}([+-])(\d{1,2})(?::(\d{2}))?/.exec(String(tz ?? '').trim());
  if (!m) return String(tz ?? '');
  const east = m[1] === '-';
  return `UTC${east ? '+' : '-'}${m[2].padStart(2, '0')}:${m[3] ?? '00'}`;
}

/**
 * Moves an ISAPI local time ("2026-12-19T18:30:24+05:30") forward by `ms`, keeping its offset,
 * so switching the clock to manual does not set it back by the time the request took.
 * @param {string} localTime @param {number} ms @returns {string}
 */
export function advanceLocalTime(localTime, ms) {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(String(localTime ?? ''));
  if (!m) return String(localTime ?? '');
  const shifted = Date.parse(`${m[1]}Z`) + Math.max(0, ms);
  return `${new Date(shifted).toISOString().slice(0, 19)}${m[2] ?? ''}`;
}

/** Settings in the CP Plus driver's shape. @returns {{ deviceName: string, ntp: object }} */
export function settingsFrom({ device, time, ntp }) {
  const byName = text(ntp?.addressingFormatType).toLowerCase() === 'hostname';
  return Object.freeze({
    deviceName: text(device?.deviceName),
    ntp: Object.freeze({
      enable: text(time?.timeMode).toUpperCase() === 'NTP',
      address: byName ? text(ntp?.hostName) : text(ntp?.ipAddress),
      port: positiveNumber(ntp?.portNo) ?? DEFAULT_NTP_PORT,
      updatePeriod: positiveNumber(ntp?.synchronizeInterval) ?? DEFAULT_NTP_MINUTES,
      timeZoneDesc: describeTimeZone(text(time?.timeZone)),
    }),
  });
}

/** New NTPServer document with the changes applied, or null when nothing changes. */
export function applyNtpServerPatch(xml, current, { address, port, updatePeriod }) {
  let doc = xml;
  if (address !== undefined && address !== current.address) {
    const isIp = IPV4.test(address);
    doc = setLeaf(doc, ['addressingFormatType'], isIp ? 'ipaddress' : 'hostname', { after: 'id' });
    doc = setLeaf(doc, [isIp ? 'ipAddress' : 'hostName'], address, { after: 'addressingFormatType' });
    doc = removeLeaf(doc, [isIp ? 'hostName' : 'ipAddress']);
  }
  if (port !== undefined && Number(port) !== current.port) doc = setLeaf(doc, ['portNo'], Number(port));
  if (updatePeriod !== undefined && Number(updatePeriod) !== current.updatePeriod) {
    doc = setLeaf(doc, ['synchronizeInterval'], Number(updatePeriod));
  }
  return doc === xml ? null : doc;
}

/** New Time document switching NTP on or off, or null when the mode already matches. */
export function applyTimeModePatch(xml, timeDoc, enable, elapsedMs = 0) {
  const isNtp = text(timeDoc.timeMode).toUpperCase() === 'NTP';
  if (Boolean(enable) === isNtp) return null;
  let doc = setLeaf(xml, ['timeMode'], enable ? 'NTP' : 'manual');
  if (!enable && text(timeDoc.localTime)) doc = setLeaf(doc, ['localTime'], advanceLocalTime(text(timeDoc.localTime), elapsedMs));
  return doc;
}

async function setDeviceName(client, name) {
  const { xml, doc } = await readDoc(client, CONFIG_PATHS.deviceInfo, 'DeviceInfo');
  if (text(doc.deviceName) === name) return false;
  await putXml(client, CONFIG_PATHS.deviceInfo, setLeaf(xml, ['deviceName'], name));
  return true;
}

async function setNtp(client, patch, now) {
  let changed = false;
  if (['address', 'port', 'updatePeriod'].some((k) => patch[k] !== undefined)) {
    const server = await readDoc(client, CONFIG_PATHS.ntp, 'NTPServer');
    const current = settingsFrom({ ntp: server.doc }).ntp;
    const next = applyNtpServerPatch(server.xml, current, patch);
    if (next) { await putXml(client, CONFIG_PATHS.ntp, next); changed = true; }
  }
  if (patch.enable !== undefined) {
    const readAt = now();
    const time = await readDoc(client, CONFIG_PATHS.time, 'Time');
    const next = applyTimeModePatch(time.xml, time.doc, patch.enable, now() - readAt);
    if (next) { await putXml(client, CONFIG_PATHS.time, next); changed = true; }
  }
  return changed;
}

/**
 * Renames one camera. IP channels live under InputProxy; a device's own (analog or sensor)
 * inputs under System/Video/inputs. Only <name> changes.
 */
async function renameCamera(client, cameraNo, name) {
  const paths = [
    { path: CAMERA_PATHS.one(cameraNo), root: 'InputProxyChannel' },
    { path: CONFIG_PATHS.videoInput(cameraNo), root: 'VideoInputChannel' },
  ];
  for (const { path, root } of paths) {
    const found = await readOptional(client, path, root);
    if (!found) continue;
    if (text(found.doc.name) === name) return;
    await putXml(client, path, setLeaf(found.xml, ['name'], name));
    return;
  }
  throw new IsapiError('NOT_FOUND', 'That channel does not exist on this recorder.');
}

/**
 * @param {{ now?: () => number }} [opts] clock, injectable for tests
 */
export function createHikvisionConfig({ now = Date.now } = {}) {
  return Object.freeze({
    /** This driver can rename channels. */
    supportsRename: true,
    renameCamera,

    /** This driver can read and write recorder settings (device name, time/NTP). */
    supportsSettings: true,

    /** Device name and time/NTP, in the CP Plus driver's shape. */
    async getSettings(client) {
      const device = await readDoc(client, CONFIG_PATHS.deviceInfo, 'DeviceInfo');
      const time = await readOptional(client, CONFIG_PATHS.time, 'Time');
      const ntp = await readOptional(client, CONFIG_PATHS.ntp, 'NTPServer');
      return settingsFrom({ device: device.doc, time: time?.doc, ntp: ntp?.doc });
    },

    /**
     * Writes only what changed. @param {{ deviceName?: string, ntp?: object }} patch
     * @returns {Promise<{ applied: string[] }>}
     */
    async setSettings(client, patch) {
      const applied = [];
      if (typeof patch.deviceName === 'string' && await setDeviceName(client, patch.deviceName)) applied.push('deviceName');
      if (patch.ntp && typeof patch.ntp === 'object' && await setNtp(client, patch.ntp, now)) applied.push('ntp');
      return { applied };
    },

    /** Each channel's IP camera settings (address, port, protocol, user), passwords excluded. */
    getCameraConfigs: (client) => readHikCameraConfigs(client),

    /** Saves one channel's IP camera settings (1-based channel). */
    setCameraConfig: (client, channel, patch) => updateHikCameraConfig(client, channel, patch),
  });
}

export const hikvisionConfig = createHikvisionConfig();
