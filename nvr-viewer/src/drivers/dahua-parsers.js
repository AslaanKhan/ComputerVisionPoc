/**
 * Parsers for Dahua-platform recorders (Dahua, CP Plus, Amcrest and other OEMs).
 * Their CGI API answers with "key=value" lines, e.g. "table.ChannelTitle[0].Name=Gate".
 */

const NAMED_RESOLUTIONS = Object.freeze({
  '1080P': [1920, 1080], '720P': [1280, 720], D1: [704, 576], CIF: [352, 288], '960H': [960, 576],
  '3M': [2048, 1536], '4M': [2560, 1440], '5M': [2592, 1944], '4K': [3840, 2160], '8M': [3840, 2160],
});
const DISK_OK_STATES = new Set(['success', 'normal']);

/**
 * @param {string|Buffer} body
 * @returns {Map<string, string>}
 */
export function parseKeyValues(body) {
  const textBody = String(body).replace(/^﻿/, '');
  const lines = textBody.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length || /^error$/i.test(lines[0])) throw new Error(`Dahua API error: ${lines.slice(0, 2).join(' ')}`);
  const pairs = lines
    .map((line) => {
      const at = line.indexOf('=');
      return at > 0 ? [line.slice(0, at).trim(), line.slice(at + 1).trim()] : null;
    })
    .filter(Boolean);
  if (!pairs.length) throw new Error('Not a key=value response');
  return new Map(pairs);
}

const positive = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * @param {string|Buffer} systemInfoBody  magicBox.cgi?action=getSystemInfo
 * @param {string|Buffer|null} versionBody  magicBox.cgi?action=getSoftwareVersion
 * @param {string|Buffer|null} [typeBody]   magicBox.cgi?action=getDeviceType ("type=CP-UNR-4K2041-V4")
 * @returns {import('../isapi/parsers.js').DeviceInfo}
 */
export function parseDahuaDeviceInfo(systemInfoBody, versionBody, typeBody = null) {
  const info = parseKeyValues(systemInfoBody);
  if (!info.has('serialNumber') && !info.has('deviceType')) throw new Error('Not a Dahua system info response');
  const version = versionBody ? parseKeyValues(versionBody).get('version') ?? '' : '';
  const [firmware, build] = version.split(/,\s*build:/i);
  // OEM firmware (e.g. CP Plus) may put a numeric code in deviceType; getDeviceType has the brand model.
  const branded = typeBody ? parseKeyValues(typeBody).get('type') ?? '' : '';
  const systemType = /^\d+$/.test(info.get('deviceType') ?? '') ? '' : info.get('deviceType');
  const model = branded || systemType || info.get('updateSerial') || '';
  // CP Plus calls its NVRs "UNR" and DVRs "UVR".
  const kind = /NVR|UNR/i.test(model) ? 'NVR' : /DVR|XVR|HCVR|UVR/i.test(model) ? 'DVR' : '';
  return Object.freeze({
    deviceName: info.get('updateSerial') && info.get('updateSerial') !== model ? `Platform ${info.get('updateSerial')}` : '',
    model,
    serialNumber: info.get('serialNumber') ?? '',
    firmwareVersion: firmware ?? '',
    firmwareReleasedDate: build ? `build ${build}` : '',
    macAddress: '',
    deviceType: kind,
  });
}

/** Groups "table.X[0].Name=..." style keys by their first index (0-based channel). */
const byChannel = (kv, pattern) => [...kv].reduce((acc, [key, value]) => {
  const m = pattern.exec(key);
  if (!m) return acc;
  const channel = Number(m[1]) + 1;
  return new Map(acc).set(channel, { ...(acc.get(channel) ?? {}), [m[2]]: value });
}, new Map());

/** @param {string|Buffer} body configManager getConfig&name=ChannelTitle @returns {Map<number, string>} */
export function parseChannelTitles(body) {
  const kv = parseKeyValues(body);
  return new Map([...byChannel(kv, /^table\.ChannelTitle\[(\d+)\]\.(Name)$/)].map(([ch, v]) => [ch, v.Name]));
}

const resolutionOf = (video) => {
  const w = positive(video.Width);
  const h = positive(video.Height);
  if (w && h) return [w, h];
  const named = String(video.resolution ?? video.Resolution ?? '');
  const sized = /^(\d+)x(\d+)$/i.exec(named);
  if (sized) return [Number(sized[1]), Number(sized[2])];
  return NAMED_RESOLUTIONS[named.toUpperCase()] ?? [null, null];
};

const toStream = (id, video = {}, sound = {}) => {
  const [width, height] = resolutionOf(video);
  return Object.freeze({
    id,
    codec: video.Compression ?? '',
    width,
    height,
    fps: positive(video.FPS),
    bitrateKbps: positive(video.BitRate),
    bitrateMode: String(video.BitRateControl ?? '').toUpperCase(),
    audio: audioOf(sound),
  });
};

/** The sound codec when a stream carries sound ("AudioEnable" plus "Audio.Compression"), else ''. */
export const audioOf = (sound = {}) => (String(sound.AudioEnable ?? '').toLowerCase() === 'true'
  ? (sound.Compression || 'audio') : '');

/**
 * @param {string|Buffer} body configManager getConfig&name=Encode
 * @returns {Map<number, { main: object, sub: object }>}
 */
export function parseEncode(body) {
  const kv = parseKeyValues(body);
  const grouped = byChannel(kv, /^table\.Encode\[(\d+)\]\.((?:MainFormat|ExtraFormat)\[0\]\.(?:Video\.\w+|AudioEnable|Audio\.Compression))$/);
  return new Map([...grouped].map(([channel, fields]) => {
    const pick = (prefix) => Object.fromEntries(Object.entries(fields)
      .filter(([k]) => k.startsWith(prefix))
      .map(([k, v]) => [k.slice(prefix.length), v]));
    const sound = (format) => ({ AudioEnable: fields[`${format}[0].AudioEnable`], Compression: fields[`${format}[0].Audio.Compression`] });
    return [channel, {
      main: toStream(String(channel * 100 + 1), pick('MainFormat[0].Video.'), sound('MainFormat')),
      sub: toStream(String(channel * 100 + 2), pick('ExtraFormat[0].Video.'), sound('ExtraFormat')),
    }];
  }));
}

/**
 * IP cameras an NVR is set up to pull from. The device key ends in the 0-based channel,
 * e.g. "uuid:System_CONFIG_NETCAMERA_INFO_2" is channel 3. Login names are not read.
 * @param {string|Buffer} body configManager getConfig&name=RemoteDevice
 * @returns {Map<number, { ipAddress: string, port: number|null, protocol: string, enabled: boolean }>}
 */
export function parseRemoteDevices(body) {
  const kv = parseKeyValues(body);
  const devices = [...kv].reduce((acc, [key, value]) => {
    const m = /^table\.RemoteDevice\.(.+)\.(Address|Enable|Port|ProtocolType)$/.exec(key);
    if (!m) return acc;
    return new Map(acc).set(m[1], { ...(acc.get(m[1]) ?? {}), [m[2]]: value });
  }, new Map());
  return new Map([...devices]
    .map(([key, d]) => [/_(\d+)$/.exec(key), d])
    .filter(([m]) => m)
    .map(([m, d]) => [Number(m[1]) + 1, Object.freeze({
      ipAddress: d.Address && !/^0\.0\.0\.0$/.test(d.Address) ? d.Address : '',
      port: positive(d.Port),
      protocol: d.ProtocolType ?? '',
      enabled: String(d.Enable).toLowerCase() === 'true',
    })]));
}

/**
 * @param {string|Buffer} body JSON from POST /cgi-bin/api/LogicDeviceManager/getCameraState
 * @returns {Map<number, boolean|'empty'>} channel -> online, or 'empty' for unused channels
 */
export function parseCameraStates(body) {
  const json = JSON.parse(String(body));
  const states = Array.isArray(json?.states) ? json.states : null;
  if (!states) throw new Error('No camera states');
  return new Map(states
    .filter((s) => Number.isInteger(s.channel))
    .map((s) => {
      const state = String(s.connectionState ?? '').toLowerCase();
      return [s.channel + 1, state === 'empty' ? 'empty' : state === 'connected'];
    }));
}

/**
 * Picks the channels that really have a camera and merges what each source knows.
 * @param {{ titles: Map<number,string>, encode: Map<number,object>, remote: Map<number,object>,
 *   states: Map<number, boolean|'empty'>|null }} parts
 * @returns {import('../isapi/parsers.js').Camera[]}
 */
export function buildDahuaCameras({ titles, encode, remote, states }) {
  const all = [...new Set([...titles.keys(), ...encode.keys(), ...remote.keys(), ...(states?.keys() ?? [])])].sort((a, b) => a - b);
  const used = remote.size ? new Set([...remote].filter(([, r]) => r.enabled && r.ipAddress).map(([ch]) => ch)) : null;
  const channels = all.filter((ch) => {
    if (states?.has(ch)) return states.get(ch) !== 'empty';
    return used ? used.has(ch) : true;
  });
  return channels.map((cameraNo) => {
    const streams = encode.get(cameraNo) ?? { main: toStream(String(cameraNo * 100 + 1)), sub: toStream(String(cameraNo * 100 + 2)) };
    const source = remote.get(cameraNo);
    const state = states?.get(cameraNo);
    return Object.freeze({
      cameraNo,
      name: titles.get(cameraNo) || `Camera ${cameraNo}`,
      ipAddress: source?.ipAddress ?? '',
      protocol: source?.protocol ?? '',
      port: source?.port ?? null,
      online: typeof state === 'boolean' ? state : null,
      main: streams.main,
      sub: streams.sub,
    });
  });
}

/**
 * @param {string|Buffer} body storageDevice.cgi?action=getDeviceAllInfo
 * @returns {import('../isapi/system-parsers.js').Disk[]}
 */
export function parseDahuaStorage(body) {
  const kv = parseKeyValues(body);
  const disks = [...kv].reduce((acc, [key, value]) => {
    const m = /^list\.info\[(\d+)\]\.(?:Detail\[(\d+)\]\.)?(\w+)$/.exec(key);
    if (!m) return acc;
    const disk = acc.get(m[1]) ?? { parts: new Map() };
    if (m[2] === undefined) return new Map(acc).set(m[1], { ...disk, [m[3]]: value });
    const parts = new Map(disk.parts).set(m[2], { ...(disk.parts.get(m[2]) ?? {}), [m[3]]: value });
    return new Map(acc).set(m[1], { ...disk, parts });
  }, new Map());
  return [...disks].map(([index, d]) => {
    const parts = [...d.parts.values()];
    const total = parts.reduce((sum, p) => sum + (Number(p.TotalBytes) || 0), 0);
    const used = parts.reduce((sum, p) => sum + (Number(p.UsedBytes) || 0), 0);
    const hasError = parts.some((p) => String(p.IsError).toLowerCase() === 'true');
    const state = d.State ?? '';
    return Object.freeze({
      id: String(Number(index) + 1),
      name: String(d.Name ?? '').replace(/^\/dev\//, '') || `Disk ${Number(index) + 1}`,
      type: '',
      status: hasError ? 'error' : state,
      healthy: !hasError && DISK_OK_STATES.has(state.toLowerCase()),
      capacityBytes: total || null,
      freeBytes: total ? Math.max(0, total - used) : null,
      property: parts[0]?.Type ?? '',
    });
  });
}

/**
 * @param {string|Buffer} timeBody global.cgi?action=getCurrentTime ("result=2026-12-18 18:31:05")
 * @param {string|Buffer|null} ntpBody configManager getConfig&name=NTP
 * @returns {{ mode: string, localTime: string, epochMs: number|null, timeZone: string }}
 */
export function parseDahuaTime(timeBody, ntpBody) {
  const result = parseKeyValues(timeBody).get('result') ?? '';
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/.exec(result);
  if (!m) throw new Error('Not a Dahua time response');
  const localTime = `${m[1]}T${m[2]}`;
  const ntp = ntpBody ? parseKeyValues(ntpBody) : new Map();
  // Dahua sends no UTC offset. Read as this PC's local time, which matches when both use the same zone.
  const epochMs = Date.parse(localTime);
  return Object.freeze({
    mode: ntp.size ? (String(ntp.get('table.NTP.Enable')).toLowerCase() === 'true' ? 'NTP' : 'manual') : '',
    localTime,
    epochMs: Number.isFinite(epochMs) ? epochMs : null,
    timeZone: ntp.get('table.NTP.TimeZoneDesc') ?? '',
  });
}

/** @param {string|Buffer} body configManager getConfig&name=Network @returns {string} first MAC address */
export function parseDahuaMac(body) {
  const kv = parseKeyValues(body);
  const preferred = kv.get('table.Network.DefaultInterface');
  return (preferred && kv.get(`table.Network.${preferred}.PhysicalAddress`))
    || [...kv].find(([k]) => k.endsWith('.PhysicalAddress'))?.[1]
    || '';
}
