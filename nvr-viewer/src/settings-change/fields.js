// The settings this app may change, per brand. Each change reads the recorder's own document,
// changes one field and writes the whole document back (CP Plus: the configManager tables and
// parameters seen when the recorder's web page pressed Apply, investigation/webui-capture;
// Hikvision: the ISAPI document of that page). Fields marked `network` can cut the recorder off
// from this app, so they need a warning and a confirmation, and a reconnect is expected.

/** @typedef {'bool'|'int'|'text'|'enum'} FieldKind */
/**
 * @typedef {{ id: string, scope: 'recorder'|'camera', label: string, kind: FieldKind,
 *   min?: number, max?: number, maxLength?: number, options?: readonly { value: string|number, label: string }[],
 *   network?: boolean, cpplus?: CpLocation, hikvision?: HikLocation }} Field
 * @typedef {{ table: string, onlyLocal?: boolean, channel?: 'camera'|number,
 *   write?: 'setConfig'|'setChannelConfig', path: (ch: number, table: unknown) => (string|number)[] }} CpLocation
 *   channel 'camera': read and written for the camera's channel; a number: read with that channel
 *   (-1 = all); write 'setChannelConfig': only the camera's entry, with `channels: [ch]`.
 * @typedef {{ path: (n: number) => string, leaf: string[] }} HikLocation
 */

export const NETWORK_WARNING = 'This changes how the recorder is reached. If the new value is wrong, the '
  + 'recorder may stop answering this app and someone may have to fix it on site. The recorder usually '
  + 'reconnects within a minute; this app waits and then says whether it came back.';

const RECORD_MODES = Object.freeze([{ value: 0, label: 'By schedule' }, { value: 1, label: 'Always' }, { value: 2, label: 'Off' }]);
const DAY_NIGHT = Object.freeze([{ value: 0, label: 'Colour' }, { value: 1, label: 'Automatic' }, { value: 2, label: 'Black and white' }]);
const HIK_ADDRESSING = Object.freeze([{ value: 'static', label: 'Fixed' }, { value: 'dynamic', label: 'DHCP' }]);

/** The Network table's main interface (eth0 unless the table says otherwise). */
const mainInterface = (table) => String(table?.DefaultInterface || 'eth0');
const level = (label, cpKey, hikKey) => ({
  id: label.toLowerCase(), scope: 'camera', label, kind: 'int', min: 0, max: 100,
  cpplus: { table: 'VideoColor', channel: 'camera', path: () => [0, cpKey] },
  hikvision: { path: (n) => `/ISAPI/Image/channels/${n}`, leaf: ['Color', hikKey] },
});
const encode = (id, label, format, key, min, max) => ({
  id, scope: 'camera', label, kind: 'int', min, max,
  cpplus: { table: 'Encode', onlyLocal: true, channel: 'camera', path: () => [format, 0, 'Video', key] },
});

/** @type {readonly Field[]} */
export const FIELDS = Object.freeze([
  {
    id: 'deviceName', scope: 'recorder', label: 'Recorder name', kind: 'text', maxLength: 32,
    cpplus: { table: 'General', path: () => ['MachineName'] },
    hikvision: { path: () => '/ISAPI/System/deviceInfo', leaf: ['deviceName'] },
  },
  { id: 'overwrite', scope: 'recorder', label: 'Overwrite the oldest recordings when the disk is full', kind: 'bool', cpplus: { table: 'StorageGroup', path: () => [0, 'OverWrite'] } },
  { id: 'diskSleep', scope: 'recorder', label: 'Disk sleep', kind: 'bool', cpplus: { table: 'HardDisk', path: () => ['SleepEnable'] } },
  { id: 'emailAlerts', scope: 'recorder', label: 'E-mail alerts', kind: 'bool', cpplus: { table: 'Email', path: () => ['Enable'] } },
  { id: 'autoConnect', scope: 'recorder', label: 'Auto Connect', kind: 'bool', network: true, cpplus: { table: 'DVRIP', path: () => ['RegisterServer', 'Enable'] } },
  { id: 'autoConnectServer', scope: 'recorder', label: 'Auto Connect server address', kind: 'text', maxLength: 128, network: true, cpplus: { table: 'DVRIP', path: () => ['RegisterServer', 'Servers', 0, 'Address'] } },
  { id: 'autoConnectPort', scope: 'recorder', label: 'Auto Connect server port', kind: 'int', min: 1, max: 65535, network: true, cpplus: { table: 'DVRIP', path: () => ['RegisterServer', 'Servers', 0, 'Port'] } },
  { id: 'tcpPort', scope: 'recorder', label: 'Recorder port (TCP)', kind: 'int', min: 1025, max: 65535, network: true, cpplus: { table: 'DVRIP', path: () => ['TCPPort'] } },
  {
    id: 'ipAddress', scope: 'recorder', label: 'IP address', kind: 'text', maxLength: 15, network: true,
    cpplus: { table: 'Network', path: (ch, t) => [mainInterface(t), 'IPAddress'] },
    hikvision: { path: () => '/ISAPI/System/Network/interfaces/1', leaf: ['IPAddress', 'ipAddress'] },
  },
  {
    id: 'gateway', scope: 'recorder', label: 'Default gateway', kind: 'text', maxLength: 15, network: true,
    cpplus: { table: 'Network', path: (ch, t) => [mainInterface(t), 'DefaultGateway'] },
    hikvision: { path: () => '/ISAPI/System/Network/interfaces/1', leaf: ['IPAddress', 'DefaultGateway', 'ipAddress'] },
  },
  { id: 'dhcp', scope: 'recorder', label: 'Get the address by DHCP', kind: 'bool', network: true, cpplus: { table: 'Network', path: (ch, t) => [mainInterface(t), 'DhcpEnable'] } },
  { id: 'addressing', scope: 'recorder', label: 'Addressing', kind: 'enum', options: HIK_ADDRESSING, network: true, hikvision: { path: () => '/ISAPI/System/Network/interfaces/1', leaf: ['IPAddress', 'addressingType'] } },

  { id: 'cameraName', scope: 'camera', label: 'Camera name', kind: 'text', maxLength: 32, cpplus: { table: 'ChannelTitle', onlyLocal: true, path: (ch) => [ch, 'Name'] } },
  level('Brightness', 'Brightness', 'brightnessLevel'),
  level('Contrast', 'Contrast', 'contrastLevel'),
  level('Saturation', 'Saturation', 'saturationLevel'),
  {
    id: 'dayNight', scope: 'camera', label: 'Day/night', kind: 'enum', options: DAY_NIGHT,
    cpplus: { table: 'VideoInOptions', channel: 'camera', path: (ch, t) => (Array.isArray(t) ? [0, 'DayNightColor'] : ['DayNightColor']) },
  },
  {
    id: 'motion', scope: 'camera', label: 'Motion detection', kind: 'bool',
    cpplus: { table: 'MotionDetect', channel: -1, write: 'setChannelConfig', path: (ch) => [ch, 'Enable'] },
    hikvision: { path: (n) => `/ISAPI/System/Video/inputs/channels/${n}/motionDetection`, leaf: ['enabled'] },
  },
  {
    id: 'osdName', scope: 'camera', label: 'Camera name on the picture', kind: 'bool',
    cpplus: { table: 'VideoWidget', path: (ch) => [ch, 'ChannelTitle', 'EncodeBlend'] },
    hikvision: { path: (n) => `/ISAPI/System/Video/inputs/channels/${n}/overlays`, leaf: ['channelNameOverlay', 'enabled'] },
  },
  {
    id: 'osdTime', scope: 'camera', label: 'Date and time on the picture', kind: 'bool',
    cpplus: { table: 'VideoWidget', path: (ch) => [ch, 'TimeTitle', 'EncodeBlend'] },
    hikvision: { path: (n) => `/ISAPI/System/Video/inputs/channels/${n}/overlays`, leaf: ['DateTimeOverlay', 'enabled'] },
  },
  encode('mainFps', 'Main stream frame rate', 'MainFormat', 'FPS', 1, 30),
  encode('mainBitrate', 'Main stream bit rate (kbit/s)', 'MainFormat', 'BitRate', 32, 16384),
  encode('subFps', 'Sub stream frame rate', 'ExtraFormat', 'FPS', 1, 30),
  encode('subBitrate', 'Sub stream bit rate (kbit/s)', 'ExtraFormat', 'BitRate', 32, 8192),
  { id: 'recordMode', scope: 'camera', label: 'Recording', kind: 'enum', options: RECORD_MODES, cpplus: { table: 'RecordMode', path: (ch) => [ch, 'Mode'] } },
  { id: 'preRecord', scope: 'camera', label: 'Pre-record (seconds)', kind: 'int', min: 0, max: 30, cpplus: { table: 'Record', path: (ch) => [ch, 'PreRecord'] } },
].map(Object.freeze));

/** @param {'cpplus'|'hikvision'} brand @returns {Field[]} */
export const fieldsFor = (brand) => FIELDS.filter((f) => f[brand]);

/** @param {'cpplus'|'hikvision'} brand @param {string} id @returns {Field|null} */
export const fieldOf = (brand, id) => fieldsFor(brand).find((f) => f.id === id) ?? null;

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/** An IPv4 address as a 32-bit number, or null. @param {unknown} value */
const ipNumber = (value) => {
  const ip = String(value ?? '').trim();
  if (!IPV4_RE.test(ip)) return null;
  return ip.split('.').reduce((n, part) => (n * 256) + Number(part), 0);
};

/**
 * Why an address cannot be a recorder's own address or gateway: "this network" (0.x),
 * loopback (127.x), multicast (224-239.x), reserved and broadcast (240.x and up); '' when fine.
 * @param {string} ip
 */
export function unusableAddress(ip) {
  const first = Number(ip.split('.')[0]);
  if (first === 0) return 'an address starting with 0 is not a device address';
  if (first === 127) return 'a 127.x address is the device itself (loopback)';
  if (first >= 224 && first <= 239) return 'a 224-239.x address is for multicast';
  if (first >= 240) return 'a 240.x address or higher (including 255.255.255.255) is reserved or broadcast';
  return '';
}

/** Where the subnet mask is kept, read to warn about a gateway outside the recorder's subnet. */
export const SUBNET_MASK = Object.freeze({
  cpplus: Object.freeze({ id: 'subnetMask', kind: 'text', cpplus: { table: 'Network', path: (ch, t) => [mainInterface(t), 'SubnetMask'] } }),
  hikvision: Object.freeze({ id: 'subnetMask', kind: 'text', hikvision: { path: () => '/ISAPI/System/Network/interfaces/1', leaf: ['IPAddress', 'subnetMask'] } }),
});

/**
 * A warning when the gateway is not in the recorder's subnet ('' when it is, or when any of
 * the three is unknown). @param {{ ip?: unknown, gateway?: unknown, mask?: unknown }} network
 */
export function subnetWarning({ ip, gateway, mask }) {
  const [a, g, m] = [ipNumber(ip), ipNumber(gateway), ipNumber(mask)];
  if (a === null || g === null || m === null || m === 0) return '';
  const net = (n) => (n & m) >>> 0;
  return net(a) === net(g) ? '' : `The gateway ${String(gateway).trim()} is outside the recorder's subnet (${String(ip).trim()}, mask ${String(mask).trim()}), so the recorder may not reach other networks.`;
}

/**
 * Checks a new value against the field. IP fields must be IPv4 addresses.
 * @param {Field} field @param {unknown} value @returns {{ value: boolean|number|string }|{ error: string }}
 */
export function validateValue(field, value) {
  if (field.kind === 'bool') return typeof value === 'boolean' ? { value } : { error: `${field.label}: send true or false.` };
  if (field.kind === 'int') {
    const ok = Number.isInteger(value) && value >= field.min && value <= field.max;
    return ok ? { value } : { error: `${field.label}: a whole number from ${field.min} to ${field.max}.` };
  }
  if (field.kind === 'enum') {
    const hit = field.options.find((o) => o.value === value);
    return hit ? { value: hit.value } : { error: `${field.label}: one of ${field.options.map((o) => o.label).join(', ')}.` };
  }
  if (typeof value !== 'string' || !value.trim() || value.length > field.maxLength || /[\u0000-\u001f<>&"]/.test(value)) {
    return { error: `${field.label}: up to ${field.maxLength} characters, without < > & " or control characters.` };
  }
  if (['ipAddress', 'gateway'].includes(field.id)) {
    if (!IPV4_RE.test(value.trim())) return { error: `${field.label}: an address like 192.168.1.10.` };
    const why = unusableAddress(value.trim());
    if (why) return { error: `${field.label}: ${why}.` };
  }
  return { value: value.trim() };
}

/** What the browser needs to show a field (no locations). @param {Field} f */
export const publicField = (f) => Object.freeze({
  id: f.id, scope: f.scope, label: f.label, kind: f.kind, min: f.min, max: f.max, maxLength: f.maxLength,
  options: f.options, network: Boolean(f.network), warning: f.network ? NETWORK_WARNING : undefined,
});
