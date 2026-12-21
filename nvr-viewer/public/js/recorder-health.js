// "Health and settings" window of a recorder, read only: recording on/off per camera, disks,
// CPU and temperature, record schedules, users and network ports, and one chosen camera's
// settings (Hikvision; CP Plus shows its own record plan, storage, user groups and remote access). Nothing here changes the recorder. Server side: src/web/health-routes.js.
import { el, facts } from './dom.js';
import { contentDialog } from './ui-kit.js';
import { settingsEditor } from './settings-edit.js';

const yesNo = (value, yes = 'Yes', no = 'No') => (value === true ? yes : value === false ? no : '');
const gb = (bytes) => (Number.isFinite(bytes) ? `${(bytes / 1024 ** 3).toFixed(0)} GB` : '');

/** "3 d 4 h" for an uptime in seconds. @param {number|null} secs */
export function uptimeText(secs) {
  if (!Number.isFinite(secs)) return '';
  const days = Math.floor(secs / 86400);
  const hours = Math.floor((secs % 86400) / 3600);
  return days ? `${days} d ${hours} h` : `${hours} h ${Math.floor((secs % 3600) / 60)} min`;
}

/**
 * One part of the window: its heading, then its content, or why it is not shown.
 * @param {string} title @param {{ available: boolean, data?: unknown, reason?: string }|undefined} section
 * @param {(data: any) => HTMLElement} render
 */
export function sectionBlock(title, section, render) {
  const body = !section ? el('p', { className: 'muted', text: 'Not available on this recorder.' })
    : section.available ? render(section.data) : el('p', { className: 'muted', text: section.reason });
  return el('section', { className: 'health-part' }, [el('h3', { text: title }), body]);
}

const table = (heads, rows) => el('table', { className: 'health-table' }, [
  el('thead', {}, [el('tr', {}, heads.map((h) => el('th', { text: h })))]),
  el('tbody', {}, rows.map((cells) => el('tr', {}, cells.map((c) => el('td', { text: c ?? '' }))))),
]);

const nothing = (text) => el('p', { className: 'muted', text });

/** Recording state per camera, with the camera's name. */
const recordingTable = (names) => (data) => (data.channels.length
  ? table(['Camera', 'Recording', 'Online'], data.channels.map((c) => [names(c.cameraNo), yesNo(c.recording, 'Recording', 'Not recording'), yesNo(c.online, 'Online', 'Offline')]))
  : nothing('The recorder listed no cameras.'));

const disksTable = (disks) => (disks.length
  ? table(['Disk', 'State', 'Size', 'Free'], disks.map((d) => [d.name || d.id, d.healthy ? d.status : `${d.status} (needs attention)`, gb(d.capacityBytes), gb(d.freeBytes)]))
  : nothing('No recording disk is fitted.'));

const systemFacts = (s) => facts([
  ['CPU', Number.isFinite(s.cpuPercent) ? `${s.cpuPercent} %` : ''],
  ['Memory in use', Number.isFinite(s.memoryUsedMb) ? `${Math.round(s.memoryUsedMb)} MB` : ''],
  ['Running for', uptimeText(s.uptimeSecs)],
  ...s.temperatures.map((t) => [t.name.replace(/([a-z])([A-Z])/g, '$1 $2'), `${t.celsius} °C`]),
]);

const schedulesTable = (names) => (tracks) => table(['Camera', 'Recording', 'Records when', 'Overwrites oldest'],
  tracks.map((t) => [names(t.cameraNo), yesNo(t.enabled, 'On', 'Off'), t.modes.join(', '), yesNo(t.loop)]));

const usersTable = (users) => table(['User', 'Level'], users.map((u) => [u.name, u.level]));

const networkTable = (nics) => table(['Port', 'Address', 'Gateway', 'DNS', 'Link'],
  nics.map((n) => [n.id, `${n.ip}${n.mask ? ` / ${n.mask}` : ''}${n.addressing ? ` (${n.addressing})` : ''}`, n.gateway, n.dns.join(', '), [n.speed ? `${n.speed} Mbit/s` : '', n.mac].filter(Boolean).join(' · ')]));

const logList = (data) => (data.events.length
  ? table(['When', 'What', 'Detail'], data.events.map((e) => [e.time ? clockText(e.time) : '', e.label, e.detail]))
  : nothing('No temperature, disk or restart entries in the last day.'));

const cpSchedulesTable = (names) => (plan) => (plan.length
  ? table(['Camera', 'Recording', 'Records when', 'Overwrites oldest'],
    plan.map((p) => [names(p.cameraNo), p.mode, p.modes.join(', '), yesNo(p.loop)]))
  : nothing('The recorder listed no record plan.'));

const cpSystemFacts = (s) => facts([['Name', s.name], ['Model', s.model], ['Serial number', s.serialNumber], ['Firmware', s.firmware], ['Recorder clock', s.clock]]);

const cpStorageFacts = (s) => facts([
  ['When the disk is full', s.overwrite === true ? 'Overwrites the oldest recordings' : s.overwrite === false ? 'Stops recording' : ''],
  ['Recordings kept for', s.keepDays ? `${s.keepDays} days at most` : ''],
  ['Disk sleep', yesNo(s.diskSleep, 'On', 'Off')],
]);

const groupsTable = (groups) => (groups.length ? table(['User group', 'Description'], groups.map((g) => [g.name, g.memo])) : nothing('No user groups listed.'));

const hostPort = (s) => `${s.address}${s.port ? `:${s.port}` : ''}`;

function cpRemoteFacts(r) {
  const online = r.autoConnect.online.map((s) => `${hostPort(s)} ${yesNo(s.online, 'connected', 'not connected')}`.trim());
  const ddns = r.ddns.filter((p) => p.enabled).map((p) => [p.protocol, p.host].filter(Boolean).join(' '));
  const mail = r.email;
  return facts([
    ['Recorder port (TCP)', r.tcpPort === null ? '' : String(r.tcpPort)],
    ['Auto Connect', [yesNo(r.autoConnect.enabled, 'On', 'Off'), r.autoConnect.servers.map(hostPort).join(', ')].filter(Boolean).join(' · ')],
    ['Auto Connect now', online.join(', ')],
    ['DDNS', r.ddns.length ? (ddns.join(', ') || 'Off') : ''],
    ['E-mail alerts', mail ? [yesNo(mail.enabled, 'On', 'Off'), mail.server && `${mail.server}${mail.port ? `:${mail.port}` : ''} (${mail.security})`,
      mail.receivers ? `${mail.receivers} receiver${mail.receivers === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ') : ''],
  ]);
}

/** Clock seconds (server) or a clock string, as "2026-12-21 11:37". */
function clockText(time) {
  const d = typeof time === 'number' ? new Date(time * 1000).toISOString() : String(time);
  return d.slice(0, 16).replace('T', ' ');
}

/**
 * The recorder part of the window.
 * @param {{ vendor: string, sections: Record<string, object> }} health @param {(n: number) => string} names
 */
export function renderHealth(health, names) {
  const s = health.sections;
  const parts = health.vendor === 'cpplus'
    ? [
      sectionBlock('Cameras', s.cameras, (list) => table(['Camera', 'State'], list.map((c) => [c.name, yesNo(c.online, 'Online', 'Offline')]))),
      sectionBlock('Disks', s.disks, disksTable),
      sectionBlock('Recorder', s.system, cpSystemFacts),
      sectionBlock('Recorder log, last day (temperature, disks, restarts)', s.recorderLog, logList),
    ]
    : [
      sectionBlock('Recording', s.recording, recordingTable(names)),
      sectionBlock('Disks', s.disks, disksTable),
      sectionBlock('Recorder', s.system, systemFacts),
    ];
  const settings = health.vendor === 'cpplus'
    ? [
      sectionBlock('Record plan', s.recordSchedules, cpSchedulesTable(names)),
      sectionBlock('Storage', s.storage, cpStorageFacts),
      sectionBlock('Users', s.users, groupsTable),
      sectionBlock('Network', s.network, networkTable),
      sectionBlock('Remote access', s.remoteAccess, cpRemoteFacts),
    ]
    : [
      sectionBlock('Record schedules', s.recordSchedules, schedulesTable(names)),
      sectionBlock('Users', s.users, usersTable),
      sectionBlock('Network', s.network, networkTable),
    ];
  return el('div', { className: 'health-group' }, [el('h2', { text: 'Recorder health' }), ...parts, el('h2', { text: 'Recorder settings' }), ...settings]);
}

const streamText = (s) => (s ? [s.codec, s.width && s.height ? `${s.width}×${s.height}` : '', s.fps ? `${s.fps} fps` : '',
  s.bitrateKbps ? `${s.bitrateKbps} kbit/s ${s.bitrateMode}`.trim() : ''].filter(Boolean).join(' · ') : '');

/** One camera's settings. @param {{ sections: Record<string, object>, message?: string }} settings */
export function renderCameraSettings(settings) {
  if (settings.message) return nothing(settings.message);
  const s = settings.sections;
  return el('div', {}, [
    sectionBlock('Video', s.encoding, (e) => facts([['Main stream', streamText(e.main)], ['Sub stream', streamText(e.sub)]])),
    sectionBlock('Motion detection', s.motion, (m) => facts([['Motion detection', yesNo(m.enabled, 'On', 'Off')], ['Sensitivity', m.sensitivity === null ? '' : String(m.sensitivity)]])),
    sectionBlock('Picture', s.image, (i) => facts([
      ['Brightness', i.brightness === null ? '' : String(i.brightness)], ['Contrast', i.contrast === null ? '' : String(i.contrast)],
      ['Saturation', i.saturation === null ? '' : String(i.saturation)], ['Day/night', i.dayNight], ['WDR', i.wdr], ['Backlight', yesNo(i.backlight, 'On', 'Off')],
    ])),
    sectionBlock('Text on the picture', s.overlays, (o) => facts([
      ['Camera name', yesNo(o.channelName, 'Shown', 'Hidden')], ['Date and time', yesNo(o.dateTime, 'Shown', 'Hidden')],
      ['Date style', o.dateStyle], ['Other text', o.texts.join(', ')],
    ])),
  ]);
}

/**
 * Opens the window and fills it as the answers come.
 * @param {{ id: string, name: string }} nvr
 * @param {{ recorderHealth: (id: string) => Promise<object>, cameraSettings: (id: string, n: number) => Promise<object>,
 *   cameras: (id: string) => Promise<{ cameras: { cameraNo: number, name: string }[] }> }} api
 */
export function openRecorderHealth(nvr, api) {
  const recorderPart = el('div', {}, [nothing('Reading the recorder…')]);
  const cameraSelect = el('select', { attrs: { 'aria-label': 'Camera' } });
  const cameraPart = el('div');
  const body = el('div', { className: 'health-body' }, [
    el('p', { className: 'muted', text: 'What the recorder reports. Changes are made only under "Change settings", one at a time.' }),
    recorderPart,
    el('h2', { text: 'Change settings' }),
    settingsEditor(nvr, 0, api),
    el('h2', { text: 'Camera settings' }),
    el('label', { className: 'field' }, [el('span', { text: 'Camera' }), cameraSelect]),
    cameraPart,
  ]);
  let names = (n) => `Camera ${n}`;
  let ticket = 0;
  async function loadCamera() {
    const mine = ++ticket;
    cameraPart.replaceChildren(nothing('Reading the camera\'s settings…'));
    try {
      const settings = await api.cameraSettings(nvr.id, Number(cameraSelect.value));
      if (mine === ticket) {
        cameraPart.replaceChildren(renderCameraSettings(settings), el('h3', { text: 'Change this camera' }), settingsEditor(nvr, Number(cameraSelect.value), api));
      }
    } catch (err) {
      if (mine === ticket) cameraPart.replaceChildren(nothing(err.message));
    }
  }
  cameraSelect.addEventListener('change', loadCamera);
  (async () => {
    const list = (await api.cameras(nvr.id).catch(() => ({ cameras: [] }))).cameras ?? [];
    const byNo = new Map(list.map((c) => [c.cameraNo, c.name || `Camera ${c.cameraNo}`]));
    names = (n) => byNo.get(n) ?? `Camera ${n}`;
    cameraSelect.replaceChildren(...list.map((c) => el('option', { text: names(c.cameraNo), attrs: { value: String(c.cameraNo) } })));
    try {
      recorderPart.replaceChildren(renderHealth(await api.recorderHealth(nvr.id), names));
    } catch (err) {
      recorderPart.replaceChildren(nothing(err.message));
    }
    if (list.length) loadCamera();
    else cameraPart.replaceChildren(nothing('No cameras are known for this recorder yet.'));
  })();
  return contentDialog({ title: `Health and settings — ${nvr.name}`, body });
}
