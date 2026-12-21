// Parsers for the CP Plus (Dahua) configuration tables and reads the health window shows. The
// requests are the ones the recorder's own web page was seen sending (investigation/webui-capture);
// some answers were only seen encrypted there, so every parser takes what it knows and ignores
// the rest. Nothing secret leaves here: passwords, user names, authority lists and tokens are
// never copied (each parser builds a new object from named fields only).

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const list = (v) => (Array.isArray(v) ? v : []);
const text = (v) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const bool = (v) => (typeof v === 'boolean' ? v : null);
/** A channel table read for one channel may come back as the entry or as a one-entry list. */
const first = (table) => obj(Array.isArray(table) ? table[0] : table);
const sum = (values) => values.reduce((a, b) => a + b, 0);

/**
 * Disks from StorageDeviceManager.getDeviceInfos (`volume: InvidualPhysicalVolume`).
 * @param {object} params @returns {{ id: string, name: string, status: string, healthy: boolean,
 *   capacityBytes: number|null, freeBytes: number|null, group: string }[]}
 */
export function parseDisks(params) {
  return list(obj(params).device).map((raw) => {
    const d = obj(raw);
    const parts = list(d.Partitions).map(obj);
    const totals = parts.map((p) => num(p.Total)).filter((n) => n !== null);
    const remains = parts.map((p) => num(p.Remain)).filter((n) => n !== null);
    const state = text(d.State);
    const partsOk = parts.every((p) => !p.Status || /available|ok|normal/i.test(text(p.Status)));
    return Object.freeze({
      id: text(d.Name),
      name: [text(d.Name), text(d.Module)].filter(Boolean).join(' · '),
      status: state || 'Unknown',
      healthy: /^(running|normal|ok)$/i.test(state) && partsOk,
      capacityBytes: num(d.Capacity) ?? (totals.length ? sum(totals) : null),
      freeBytes: remains.length ? sum(remains) : null,
      group: text(parts[0]?.Group ?? d.Parent),
    });
  });
}

/** Record types in a schedule mask (bit 0 regular, 1 motion, 2 alarm, 3 card), as Dahua documents. */
const MASK_TYPES = Object.freeze([[1, 'Continuous'], [2, 'Motion'], [4, 'Alarm'], [8, 'Card']]);
const SECTION_RE = /^(\d+)\s+\d{2}:\d{2}:\d{2}-\d{2}:\d{2}:\d{2}$/;
/** RecordMode.Mode: 0 follows the schedule, 1 records all the time (manual), 2 is off. */
const MODE_TEXT = Object.freeze({ 0: 'By schedule', 1: 'Always (manual)', 2: 'Off' });

/** The record types used anywhere in the week (the 8th row, holidays, is left out). */
function scheduleTypes(timeSection) {
  let mask = 0;
  for (const day of list(timeSection).slice(0, 7)) {
    for (const section of list(day)) {
      const m = SECTION_RE.exec(text(section));
      if (m) mask |= Number(m[1]);
    }
  }
  const types = MASK_TYPES.filter(([bit]) => mask & bit).map(([, name]) => name);
  return mask & ~0xf ? [...types, 'Other'] : types;
}

/**
 * Record plan per camera from the Record and RecordMode tables (one entry per channel).
 * @param {unknown} record @param {unknown} recordMode @param {{ overwrite: boolean|null }} [storage]
 * @returns {{ cameraNo: number, enabled: boolean|null, mode: string, modes: string[], loop: boolean|null, preRecordSecs: number|null }[]}
 */
export function parseRecordPlan(record, recordMode, { overwrite = null } = {}) {
  const records = list(record).map(obj);
  const modes = list(recordMode).map(obj);
  const count = Math.max(records.length, modes.length);
  return Array.from({ length: count }, (_, ch) => {
    const code = num(modes[ch]?.Mode);
    const types = scheduleTypes(records[ch]?.TimeSection);
    const mode = code === null ? '' : MODE_TEXT[code] ?? `Mode ${code}`;
    return Object.freeze({
      cameraNo: ch + 1,
      enabled: code === null ? null : code !== 2,
      mode,
      modes: code === 1 ? ['All the time'] : code === 2 ? [] : types,
      loop: overwrite,
      preRecordSecs: num(records[ch]?.PreRecord),
    });
  });
}

/**
 * Storage rules: StorageGroup (overwrite, days kept) and HardDisk (disk sleep).
 * @param {unknown} group @param {unknown} hardDisk
 */
export function parseStorage(group, hardDisk) {
  const g = first(group);
  const hold = num(g.FileHoldTime);
  return Object.freeze({
    overwrite: bool(g.OverWrite),
    keepDays: hold && hold > 0 ? hold : null,
    diskSleep: bool(obj(hardDisk).SleepEnable),
  });
}

/** Users' groups from userManager.getGroupInfoAll: names and descriptions only. */
export function parseGroups(params) {
  return list(params).map(obj).filter((g) => text(g.Name))
    .map((g) => Object.freeze({ name: text(g.Name), memo: text(g.Memo) }));
}

/**
 * Network ports from the Network table: every entry with an IP address.
 * @returns {{ id: string, ip: string, mask: string, addressing: string, gateway: string, dns: string[], speed: number|null, mac: string }[]}
 */
export function parseNetwork(table) {
  const t = obj(table);
  return Object.entries(t).filter(([, v]) => obj(v).IPAddress)
    .map(([id, raw]) => {
      const n = obj(raw);
      return Object.freeze({
        id,
        ip: text(n.IPAddress),
        mask: text(n.SubnetMask),
        addressing: n.DhcpEnable === true ? 'DHCP' : n.DhcpEnable === false ? 'fixed' : '',
        gateway: text(n.DefaultGateway),
        dns: list(n.DnsServers).map(text).filter(Boolean),
        speed: num(n.Speed),
        mac: text(n.PhysicalAddress),
      });
    })
    .sort((a, b) => (a.id === text(t.DefaultInterface) ? -1 : b.id === text(t.DefaultInterface) ? 1 : a.id.localeCompare(b.id)));
}

/**
 * Remote access: the private-protocol ports and Auto Connect (DVRIP, DVRIP.getAutoRegisterState),
 * DDNS providers (no user names or passwords) and the e-mail server (no account details).
 */
export function parseRemoteAccess({ dvrip, register, ddns, email }) {
  const d = obj(dvrip);
  const reg = obj(d.RegisterServer);
  const states = list(obj(register).States).map(obj);
  const e = obj(email);
  return Object.freeze({
    tcpPort: num(d.TCPPort),
    udpPort: num(d.UDPPort),
    sslPort: num(d.SSLPort),
    maxConnections: num(d.MaxConnections),
    autoConnect: Object.freeze({
      enabled: bool(reg.Enable),
      servers: list(reg.Servers).map(obj).filter((s) => text(s.Address))
        .map((s) => Object.freeze({ address: text(s.Address), port: num(s.Port) })),
      online: states.map((s) => Object.freeze({ address: text(s.Ip), port: num(s.Port), online: bool(s.IsOnline) })),
    }),
    ddns: list(ddns).map(obj).filter((p) => text(p.Protocol))
      .map((p) => Object.freeze({ protocol: text(p.Protocol), enabled: bool(p.Enable), host: text(p.HostName) })),
    email: email === undefined ? null : Object.freeze({
      enabled: bool(e.Enable),
      server: text(e.Address),
      port: num(e.Port),
      security: e.SslEnable === true ? 'SSL' : e.TlsEnable === true ? 'TLS' : 'None',
      receivers: list(e.Receivers).filter((r) => text(r)).length,
    }),
  });
}

/**
 * The recorder's name, model and clock: device info (as for "Test connection"), General and
 * global.getCurrentTime.
 */
export function parseSystem({ device, general, time }) {
  const dev = obj(device);
  const t = obj(time);
  return Object.freeze({
    name: text(obj(general).MachineName) || text(dev.deviceName),
    model: text(dev.model),
    serialNumber: text(dev.serialNumber),
    firmware: text(dev.firmwareVersion),
    clock: text(t.time),
  });
}

/** One stream of the Encode table (MainFormat / ExtraFormat). */
function streamOf(format) {
  const f = obj(list(format)[0]);
  const v = obj(f.Video);
  if (!Object.keys(v).length) return null;
  return Object.freeze({
    enabled: bool(f.VideoEnable),
    codec: text(v.Compression),
    width: num(v.Width),
    height: num(v.Height),
    fps: num(v.FPS),
    bitrateKbps: num(v.BitRate),
    bitrateMode: text(v.BitRateControl),
  });
}

/** Main and sub stream of one camera from the Encode table (read for that channel). */
export function parseEncoding(table) {
  const t = first(table);
  return Object.freeze({ main: streamOf(t.MainFormat), sub: streamOf(t.ExtraFormat) });
}

/** VideoInOptions.DayNightColor: 0 always colour, 1 automatic, 2 always black and white. */
const DAY_NIGHT = Object.freeze({ 0: 'Colour', 1: 'Automatic', 2: 'Black and white' });

/**
 * Picture of one camera: VideoColor (brightness, contrast, saturation) and VideoInOptions
 * (day/night, backlight, WDR).
 */
export function parseImage(color, options) {
  const c = first(color);
  const o = first(options);
  const dn = num(o.DayNightColor);
  const wdr = obj(o.WideDynamicRange ?? o.WDR);
  const backlight = num(o.Backlight);
  return Object.freeze({
    brightness: num(c.Brightness),
    contrast: num(c.Contrast),
    saturation: num(c.Saturation),
    dayNight: dn === null ? '' : DAY_NIGHT[dn] ?? String(dn),
    wdr: wdr.Enable === true ? 'On' : wdr.Enable === false ? 'Off' : '',
    backlight: backlight === null ? bool(o.BacklightEnable) : backlight !== 0,
  });
}

/** Motion detection of one camera from the MotionDetect table (all channels). */
export function parseMotion(table, channel) {
  const m = obj(list(table)[channel]);
  const window = obj(list(m.MotionDetectWindow)[0]);
  return Object.freeze({
    enabled: bool(m.Enable),
    sensitivity: num(window.Sensitive) ?? num(m.Level),
  });
}

/** Text on the picture of one camera from the VideoWidget table (all channels). */
export function parseOverlays(table, channel) {
  const w = obj(list(table)[channel]);
  const shown = (part) => bool(obj(part).EncodeBlend);
  return Object.freeze({
    channelName: shown(w.ChannelTitle),
    dateTime: shown(w.TimeTitle),
    dateStyle: obj(w.TimeTitle).ShowWeek === true ? 'With weekday' : '',
    texts: list(w.CustomTitle).map(obj).filter((t) => t.EncodeBlend === true && text(t.Text)).map((t) => text(t.Text)),
  });
}
