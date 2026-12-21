// LAN camera search for CP Plus / Dahua recorders: the recorder itself searches its own network
// (multicast discovery), so this works remotely over Auto Connect. Sequence, as the recorder's
// own tools use it: deviceDiscovery.factory.instance -> attach -> start; each device found is
// pushed as a client.notifyDeviceInfo notification; then stop -> detach -> destroy.
import { IsapiError } from '../isapi/client.js';
import { logger } from '../logger.js';

export const SEARCH_SECONDS = 8;
const NOTIFY_METHOD = 'client.notifyDeviceInfo';
const running = new WeakSet();

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Device entries inside a notification's params, wherever the firmware puts them. */
export function devicesIn(params) {
  if (!params || typeof params !== 'object') return [];
  if (Array.isArray(params)) return params.filter((d) => d && typeof d === 'object');
  for (const key of ['deviceInfo', 'DeviceInfo', 'info', 'devices', 'Devices']) {
    const value = params[key];
    if (Array.isArray(value)) return value.filter((d) => d && typeof d === 'object');
    if (value && typeof value === 'object') return [value];
  }
  return [params];
}

async function call(session, method, params, object) {
  const reply = await session.rpc(method, params, object === undefined ? {} : { object });
  if (reply.error || reply.result === false) {
    throw new IsapiError('BAD_RESPONSE', `${method} was rejected${reply.error ? `: ${reply.error.message || reply.error.code}` : ''}.`);
  }
  return reply;
}

/**
 * Asks the recorder to search its LAN and returns the raw device entries it reports.
 * @param {object} session  a CpplusSession @param {{ seconds?: number }} [opts]
 * @returns {Promise<object[]>}
 */
export async function searchLanRaw(session, { seconds = SEARCH_SECONDS } = {}) {
  if (running.has(session)) throw new IsapiError('BAD_REQUEST', 'A camera search is already running on this recorder.');
  running.add(session);
  const found = [];
  const onNotify = (message) => {
    if (message.method !== NOTIFY_METHOD) return;
    found.push(...devicesIn(message.params));
  };
  let object;
  try {
    object = (await call(session, 'deviceDiscovery.factory.instance', null)).result;
    if (!object) throw new IsapiError('BAD_RESPONSE', 'The recorder could not start a camera search.');
    session.on('notify', onNotify);
    await call(session, 'deviceDiscovery.attach', { proc: object }, object);
    await call(session, 'deviceDiscovery.start', { timeout: String(seconds) }, object);
    await sleep(seconds * 1000);
    logger.info(`LAN camera search: the recorder reported ${found.length} device entr${found.length === 1 ? 'y' : 'ies'}.`);
    return found;
  } finally {
    session.off('notify', onNotify);
    if (object) {
      for (const [method, params] of [['deviceDiscovery.stop', null], ['deviceDiscovery.detach', { proc: object }], ['deviceDiscovery.destroy', null]]) {
        await session.rpc(method, params, { object }).catch(() => {});
      }
    }
    running.delete(session);
  }
}

const str = (v) => (v === undefined || v === null ? '' : String(v).trim());
const num = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 && Number(v) <= 65535 ? Number(v) : null);
const RECORDER_CLASS = /^(NVR|DVR|XVR|HCVR|EVS|IVSS)/i;

/**
 * One discovered device in a browser-friendly shape, or null if it has no usable address.
 * Accepts the field layouts Dahua-family firmware uses (nested IPv4Address or flat IPAddress).
 * @param {object} entry @returns {object|null}
 */
export function normalizeDevice(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const info = (entry.deviceInfo && typeof entry.deviceInfo === 'object') ? { ...entry, ...entry.deviceInfo }
    : (entry.DeviceInfo && typeof entry.DeviceInfo === 'object') ? { ...entry, ...entry.DeviceInfo } : entry;
  const address = str(info.IPv4Address?.IPAddress ?? info.IPAddress ?? info.IP ?? info.Address ?? info.ip);
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(address) || address === '0.0.0.0') return null;
  const vendor = str(info.Vendor || info.Manufacturer);
  const protocolHint = str(info.Protocol) || vendor;
  const deviceClass = str(info.DeviceClass);
  const model = str(info.DeviceType ?? info.DetailType ?? info.Model);
  return Object.freeze({
    address,
    port: num(info.Port ?? info.TcpPort),
    httpPort: num(info.HttpPort),
    mac: str(info.Mac ?? info.mac).toLowerCase().replace(/-/g, ':'),
    model,
    vendor,
    name: str(info.MachineName ?? info.DeviceName),
    serialNo: str(info.SerialNo),
    isRecorder: RECORDER_CLASS.test(deviceClass) || RECORDER_CLASS.test(model),
    protocol: /^(private|dahua|cpplus|cp plus)$/i.test(protocolHint) ? 'CPPLUS' : 'Onvif',
  });
}

/**
 * Combines two reports of the same device. The recorder can report a device more than once
 * (one report may be sparse), so empty fields never overwrite filled ones.
 */
export function mergeDevices(a, b) {
  const out = { ...a };
  for (const [key, value] of Object.entries(b)) {
    if (value !== '' && value !== null && value !== undefined) out[key] = value;
  }
  out.isRecorder = a.isRecorder || b.isRecorder;
  out.protocol = a.protocol === 'CPPLUS' || b.protocol === 'CPPLUS' ? 'CPPLUS' : 'Onvif';
  return Object.freeze(out);
}

/** Normalized, de-duplicated (by MAC, else address) and sorted by address. */
export function normalizeResults(raw) {
  const byKey = new Map();
  for (const device of raw.map(normalizeDevice).filter(Boolean)) {
    const key = device.mac || device.address;
    byKey.set(key, byKey.has(key) ? mergeDevices(byKey.get(key), device) : device);
  }
  const ipKey = (ip) => ip.split('.').map((n) => n.padStart(3, '0')).join('.');
  return [...byKey.values()].sort((a, b) => ipKey(a.address).localeCompare(ipKey(b.address)));
}

/** Has the recorder search its LAN; returns the cameras (and other devices) it found. */
export async function searchCameras(session) {
  return normalizeResults(await searchLanRaw(session));
}
