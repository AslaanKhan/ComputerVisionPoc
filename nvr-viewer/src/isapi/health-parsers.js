// Read-only Hikvision health and settings answers (ISAPI GETs). Firmware differ in which fields
// they send and how they name a few of them, so every field is optional and a missing one is
// left out rather than guessed. Passwords in a user list are never read.
import { parseXml, text, toArray } from './parsers.js';

/** "1"/"true" -> true, "0"/"false" -> false, anything else -> null. */
export const flag = (value) => {
  const v = text(value).trim().toLowerCase();
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  return null;
};

/** A finite number, or null. */
export const number = (value) => {
  const raw = text(value).trim();
  const n = Number(raw);
  return raw !== '' && Number.isFinite(n) ? n : null;
};

/** The first non-empty of several field names. */
const first = (obj, names) => {
  for (const name of names) {
    const value = text(obj?.[name]).trim();
    if (value) return value;
  }
  return '';
};

/** The document's root element, or a plain error when it is something else. */
function rootOf(xml, name) {
  const root = parseXml(xml)?.[name];
  if (!root || typeof root !== 'object') throw new Error(`Response is not an ISAPI ${name} document`);
  return root;
}

/**
 * GET /ISAPI/System/workingstatus: whether each channel records and is online.
 * @param {string|Buffer} xml
 * @returns {{ channels: { cameraNo: number, recording: boolean|null, online: boolean|null, bitrateKbps: number|null }[] }}
 */
export function parseWorkingStatus(xml) {
  const root = rootOf(xml, 'WorkingStatus');
  const raw = [...toArray(root.ChanStatus), ...toArray(root.ChanStatusList?.ChanStatus)];
  const channels = raw.map((ch) => ({
    cameraNo: number(first(ch, ['chanNo', 'channelNo', 'id'])),
    recording: flag(first(ch, ['record', 'recordStatus'])),
    online: flag(ch.online),
    bitrateKbps: number(ch.bitRate),
  })).filter((ch) => Number.isInteger(ch.cameraNo) && ch.cameraNo >= 1);
  return Object.freeze({ channels: channels.map((c) => Object.freeze(c)) });
}

/** Every element under `node` whose name mentions temperature and holds a number. */
function temperaturesIn(node, path = '') {
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) => {
    if (typeof value === 'object') return toArray(value).flatMap((v) => temperaturesIn(v, key));
    const celsius = /temperature/i.test(key) ? number(value) : null;
    return celsius === null ? [] : [{ name: path ? `${path} ${key}` : key, celsius }];
  });
}

/**
 * GET /ISAPI/System/status: CPU, memory, uptime and temperatures, where the firmware gives them.
 * @param {string|Buffer} xml
 */
export function parseDeviceStatus(xml) {
  const root = rootOf(xml, 'DeviceStatus');
  const cpu = toArray(root.CPUList?.CPU)[0];
  const memory = toArray(root.MemoryList?.Memory)[0];
  return Object.freeze({
    uptimeSecs: number(root.deviceUpTime),
    cpuPercent: number(cpu?.cpuUtilization),
    memoryUsedMb: number(memory?.memoryUsage),
    memoryFreeMb: number(memory?.memoryAvailable),
    temperatures: Object.freeze(temperaturesIn(root)),
  });
}

/** Hikvision recording modes in words. */
const RECORD_MODES = Object.freeze({
  CMR: 'Continuous', MOTION: 'Motion', ALARM: 'Alarm', EDR: 'Motion or alarm', ALARMANDMOTION: 'Motion and alarm',
  ALLEVENT: 'All events', VCA: 'Smart events', COMMAND: 'Command', MANUAL: 'Manual',
});
const modeWords = (mode) => RECORD_MODES[mode.toUpperCase()] ?? mode;

/**
 * GET /ISAPI/ContentMgmt/record/tracks: each camera's recording schedule, summed up.
 * @param {string|Buffer} xml
 * @returns {{ cameraNo: number, trackId: string, enabled: boolean|null, loop: boolean|null, modes: string[] }[]}
 */
export function parseRecordTracks(xml) {
  const root = rootOf(xml, 'TrackList');
  return toArray(root.Track).map((track) => {
    const trackId = first(track, ['id']);
    const blocks = toArray(track.TrackSchedule?.ScheduleBlock);
    const actions = blocks.flatMap((b) => toArray(b.ScheduleAction)).map((a) => text(a?.Actions?.ActionRecordingMode).trim());
    const modes = [...new Set([...actions, text(track.DefaultRecordingMode).trim()].filter(Boolean).map(modeWords))];
    return Object.freeze({
      cameraNo: Math.floor((number(trackId) ?? 0) / 100) || (number(track.Channel) ?? 0),
      trackId, enabled: flag(track.Enable), loop: flag(track.LoopEnable), modes: Object.freeze(modes),
    });
  }).filter((t) => t.cameraNo >= 1 && /01$/.test(t.trackId));
}

/** GET /ISAPI/System/Video/inputs/channels/<n>/motionDetection. @param {string|Buffer} xml */
export function parseMotionDetection(xml) {
  const root = rootOf(xml, 'MotionDetection');
  const layout = root.MotionDetectionLayout ?? toArray(root.MotionDetectionRegionList?.MotionDetectionRegion)[0] ?? {};
  return Object.freeze({
    enabled: flag(root.enabled),
    sensitivity: number(layout.sensitivityLevel),
    regionType: text(root.regionType).trim(),
  });
}

/** GET /ISAPI/Image/channels/<n>: colour and day/night. @param {string|Buffer} xml */
export function parseImageChannel(xml) {
  const root = rootOf(xml, 'ImageChannel');
  return Object.freeze({
    brightness: number(root.Color?.brightnessLevel),
    contrast: number(root.Color?.contrastLevel),
    saturation: number(root.Color?.saturationLevel),
    dayNight: text(root.IrcutFilter?.IrcutFilterType).trim(),
    wdr: text(root.WDR?.mode).trim(),
    backlight: flag(root.BLC?.enabled),
  });
}

/** GET /ISAPI/System/Video/inputs/channels/<n>/overlays: what is written on the picture. */
export function parseOverlays(xml) {
  const root = rootOf(xml, 'VideoOverlay');
  const date = root.DateTimeOverlay ?? {};
  const texts = toArray(root.TextOverlayList?.TextOverlay)
    .filter((t) => flag(t.enabled) !== false)
    .map((t) => text(t.displayText).trim())
    .filter(Boolean);
  return Object.freeze({
    channelName: flag(root.channelNameOverlay?.enabled),
    dateTime: flag(date.enabled),
    dateStyle: text(date.dateStyle).trim(),
    timeStyle: text(date.timeStyle).trim(),
    texts: Object.freeze(texts),
  });
}

/**
 * GET /ISAPI/Security/users: names and levels only. Any password field is never read.
 * @param {string|Buffer} xml @returns {{ id: string, name: string, level: string }[]}
 */
export function parseUsers(xml) {
  const root = rootOf(xml, 'UserList');
  return toArray(root.User).map((u) => Object.freeze({
    id: text(u.id).trim(), name: text(u.userName).trim(), level: text(u.userLevel).trim(),
  })).filter((u) => u.name);
}

/** GET /ISAPI/System/Network/interfaces: addresses and link of each network port. */
export function parseNetworkInterfaces(xml) {
  const root = rootOf(xml, 'NetworkInterfaceList');
  return toArray(root.NetworkInterface).map((nic) => {
    const ip = nic.IPAddress ?? {};
    return Object.freeze({
      id: text(nic.id).trim(),
      addressing: text(ip.addressingType).trim(),
      ip: text(ip.ipAddress).trim(),
      mask: text(ip.subnetMask).trim(),
      gateway: text(ip.DefaultGateway?.ipAddress).trim(),
      dns: Object.freeze([ip.PrimaryDNS?.ipAddress, ip.SecondaryDNS?.ipAddress].map((d) => text(d).trim()).filter(Boolean)),
      mac: text(nic.Link?.MACAddress).trim(),
      speed: text(nic.Link?.speed).trim(),
      mtu: number(nic.Link?.MTU),
    });
  });
}
