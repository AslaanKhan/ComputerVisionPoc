import { placeText } from './app-info.js';
import { el, facts } from './dom.js';
import { icon } from './icons.js';
import { bitrate, bytes, clockDrift, nvrLocalTime, onlineState, pad2, resolution, timeOfDay } from './format.js';
import { healthView } from './health.js';
import { downloadSnapshot, openSnapshot } from './grid.js';
import { abilityFacts } from './abilities.js';
import { certificateBlock } from './certificate-approval.js';

const NEAR_FULL = 0.98;
const VENDOR_NAMES = Object.freeze({ hikvision: 'Hikvision / Prama', dahua: 'CP Plus / Dahua' });
const COPY_FEEDBACK_MS = 1500;

const group = (label, ...children) => el('div', {}, [el('div', { className: 'group-label', text: label }), ...children]);
const placeholder = (text) => el('p', { className: 'muted', text });
const skeleton = () => el('div', { className: 'skeleton-lines' }, Array.from({ length: 6 }, () => el('span')));
const mono = (text) => el('span', { className: 'mono', text });

/** A readable address line: web URL, private-protocol address, or Auto Connect id. */
function addressLabel(nvr) {
  if (nvr.vendor === 'cpplus') {
    return nvr.host ? `${nvr.host}:${nvr.sdkPort || 25001}` : `Auto Connect · ${nvr.registrationId || 'remote'}`;
  }
  return `${nvr.useHttps ? 'https' : 'http'}://${nvr.host}:${nvr.httpPort}`;
}

function diskCard(disk) {
  const used = disk.capacityBytes && disk.freeBytes !== null ? disk.capacityBytes - disk.freeBytes : null;
  const ratio = used !== null ? used / disk.capacityBytes : null;
  const meter = el('div', { className: `disk-meter ${ratio !== null && ratio >= NEAR_FULL ? 'full' : ''}` }, [
    el('span', { attrs: { style: `width:${Math.round((ratio ?? 0) * 100)}%` } }),
  ]);
  return el('div', { className: `disk ${disk.healthy ? '' : 'bad'}` }, [
    el('div', { className: 'disk-head' }, [
      el('span', { className: 'disk-name', text: [disk.name || `Disk ${disk.id}`, disk.type].filter(Boolean).join('  ') }),
      el('span', { className: `disk-status ${disk.healthy ? 'ok' : 'bad'}`, text: disk.healthy ? 'Healthy' : disk.status || 'Problem' }),
    ]),
    meter,
    el('div', { className: 'disk-sub mono' }, [
      el('span', { text: used !== null ? `${bytes(used)} used` : 'Usage unknown' }),
      el('span', { text: `${bytes(disk.capacityBytes)} total` }),
    ]),
  ]);
}

function disksBlock(disks) {
  if (disks === null) return group('Recording disks', placeholder('This recorder user may not read disk status.'));
  if (!disks.length) {
    return group('Recording disks', el('div', { className: 'note' }, [
      icon('warning'), el('span', { text: 'No disk installed. The recorder shows live video but records nothing.' }),
    ]));
  }
  const nearlyFull = disks.some((d) => d.healthy && d.capacityBytes && d.freeBytes !== null && d.freeBytes / d.capacityBytes < 1 - NEAR_FULL);
  return group('Recording disks', ...disks.map(diskCard),
    nearlyFull ? el('p', { className: 'hint', text: 'A full disk is normal: the recorder overwrites its oldest video.' }) : null);
}

function clockBlock(time, checkedAt, noun = 'recorder') {
  if (!time) return group('Clock', placeholder(`The ${noun} did not report its time.`));
  const drift = clockDrift(time.epochMs, checkedAt);
  return group('Clock', facts([
    [`${capitalize(noun)} time`, mono(nvrLocalTime(time.localTime))],
    ['Set by', time.mode === 'NTP' ? 'Internet time server' : time.mode],
    ['Time zone', time.timeZone],
    ['Difference', el('span', { className: drift.ok ? '' : 'state offline', text: drift.text })],
  ]));
}

const capitalize = (word) => word.charAt(0).toUpperCase() + word.slice(1);

/**
 * Says plainly that the recorder (or camera), not this page, is the problem.
 * @param {{ status: string, message?: string }|null} health @param {number|null} lastSeenAt @param {string} fallback
 * @param {'recorder'|'camera'} [noun]
 */
function unreachableBlock(health, lastSeenAt, fallback, noun = 'recorder') {
  const auth = health?.status === 'auth';
  const detail = auth
    ? `The ${noun} rejected the user name or password. Fix it with “Edit ${noun}…” in its ⋯ menu.`
    : `This page is working, but the ${noun} did not answer.${lastSeenAt ? ` It last answered at ${timeOfDay(lastSeenAt)}.` : ''}`;
  return el('div', { className: 'panel-empty' }, [
    icon(auth ? 'warning' : 'wifi-slash', { size: 22 }),
    el('strong', { text: auth ? 'Wrong password' : `${capitalize(noun)} not responding` }),
    el('span', { text: detail }),
    (health?.message || fallback) ? el('span', { className: 'panel-empty-reason mono', text: health?.message || fallback }) : null,
  ]);
}

/** Buttons for the recorder: camera list and settings work for CP Plus and Hikvision recorders. */
function recorderActions({ canConfigure, onSettings, onCameras, onReload, onShare, isStandalone = false }) {
  const reason = canConfigure ? undefined : 'Only for CP Plus and Hikvision recorders';
  const noun = isStandalone ? 'camera' : 'recorder';
  const button = (label, title, handler, disabled) => el('button', {
    className: 'btn btn-sm', attrs: { type: 'button', title: disabled ? reason : title, 'aria-disabled': disabled ? 'true' : undefined },
    on: { click: () => { if (!disabled) handler?.(); } },
  }, [label]);
  return el('div', { className: 'actions' }, [
    onCameras && !isStandalone ? button('Cameras', 'Which camera is connected to each channel', onCameras, !canConfigure) : null,
    onSettings && (canConfigure || !isStandalone) ? button('Settings', `${capitalize(noun)} name and clock`, onSettings, !canConfigure) : null,
    onReload ? button('Reload', isStandalone ? 'Ask the camera for its details again' : 'Ask the recorder for its cameras and details again', onReload, false) : null,
    onShare ? button('Show QR', `Open this ${noun} on a phone`, onShare, false) : null,
  ]);
}

/**
 * Recorder details: plain facts by default; addresses, ports, firmware, serial and MAC
 * only in admin mode.
 * @param {HTMLElement} body @param {HTMLElement} meta
 * @param {{ nvr: object|null, health: { status: string, message?: string, checkedAt?: number }|null,
 *   lastSeenAt: number|null, overview: object|null, overviewState: string, overviewError: string,
 *   counts: { total: number, online: number, offline: number }, isAdmin?: boolean, canConfigure?: boolean,
 *   onSettings?: () => void, onCameras?: () => void, onReload?: () => void, onShare?: () => void, isStandalone?: boolean,
 *   onCertificateChanged?: () => void }} view
 *   isStandalone: a single camera added on its own, worded as a camera and without disks
 *   onShare: "Show QR", to open this recorder on a phone
 *   onCertificateChanged: after a CP Plus Auto Connect certificate was approved or forgotten
 */
export function renderRecorder(body, meta, {
  nvr, health, lastSeenAt, overview, overviewState, overviewError, counts, isAdmin = false, canConfigure = false, onSettings, onCameras, onReload,
  onShare, isStandalone: isStandaloneIn = false, onCertificateChanged,
}) {
  meta.textContent = '';
  if (!nvr) { body.replaceChildren(placeholder('This entry was removed.')); return; }
  const isStandalone = isStandaloneIn || overview?.device?.deviceKind === 'camera';
  const noun = isStandalone ? 'camera' : 'recorder';
  const status = healthView(health);
  const working = !counts.total ? ''
    : isStandalone ? (counts.offline ? 'Not sending' : 'Sending')
      : `${counts.total - counts.offline} of ${counts.total} sending video`;
  const connection = group('Connection', facts([
    ['Status', el('span', { className: `state ${status.tone}`, attrs: { title: status.title }, text: status.label })],
    ['Last answered', lastSeenAt ? mono(timeOfDay(lastSeenAt)) : ''],
    [isStandalone ? 'Video' : 'Cameras', working],
    ['Video comes', placeText(nvr)],
    // The address is sent only to whoever manages the recorder (recorders.manage).
    ...(isAdmin && nvr.rtspPort !== undefined ? [
      ['Address', mono(addressLabel(nvr))],
      ['RTSP port', mono(String(nvr.rtspPort))],
      ['Protocol', nvr.vendor],
      ['User', nvr.username],
    ] : []),
  ]));
  const actions = recorderActions({ canConfigure, onSettings, onCameras, onReload, onShare, isStandalone });
  // CP Plus at another site: the certificate the admin approves (or still has to), first when waiting.
  const block = certificateBlock(nvr, { onChanged: onCertificateChanged });
  const certificate = block ? [block] : [];
  const waitingApproval = block && !nvr.tlsPin ? certificate : [];
  const down = health?.status === 'offline' || health?.status === 'auth';
  if (down) {
    meta.textContent = status.label;
    body.replaceChildren(
      ...waitingApproval,
      unreachableBlock(isAdmin ? health : { status: health.status }, lastSeenAt, isAdmin ? overviewError : '', noun),
      connection, actions, ...(waitingApproval.length ? [] : certificate),
    );
    return;
  }
  if (overviewState === 'loading' || overviewState === 'idle') { body.replaceChildren(skeleton(), connection, ...certificate, actions); return; }
  if (overviewState === 'error') {
    meta.textContent = 'Details unavailable';
    body.replaceChildren(el('div', { className: 'notice error' }, [
      icon('warning'),
      el('span', { className: 'notice-text', text: `The ${noun} answered, but would not give its details: ${overviewError}` }),
    ]), connection, ...certificate, actions);
    return;
  }
  const device = overview?.device;
  meta.textContent = isAdmin ? [VENDOR_NAMES[overview?.vendor], device?.deviceType].filter(Boolean).join('  ') : '';
  body.replaceChildren(
    el('div', { className: 'panel-title' }, [el('strong', { text: nvr.name })]),
    facts([
      ['Model', device?.model ?? ''],
      ...(isAdmin && device ? [
        ['Firmware', [device.firmwareVersion, device.firmwareReleasedDate].filter(Boolean).join(', ')],
        ['Serial', mono(device.serialNumber)],
        ['MAC address', device.macAddress ? mono(device.macAddress) : ''],
        ['Device name', device.deviceName],
      ] : []),
    ]),
    actions,
    connection,
    ...certificate,
    clockBlock(overview?.time ?? null, overview?.checkedAt ?? Date.now(), noun),
    // A camera has no recording disks of its own: leave the section out rather than say "none".
    ...(isStandalone ? [] : [disksBlock(overview?.disks ?? null)]),
  );
}

function streamsTable(camera, quality) {
  const rows = [
    ['Codec', (s) => s.codec],
    ['Resolution', (s) => resolution(s.width, s.height)],
    ['Frame rate', (s) => (s.fps ? `${s.fps} fps` : '')],
    ['Bitrate', (s) => (s.bitrateKbps ? `${s.bitrateMode === 'VBR' ? 'up to ' : ''}${bitrate(s.bitrateKbps)}` : '')],
    ['Rate control', (s) => s.bitrateMode],
    ['Stream ID', (s) => s.id],
  ];
  const head = (label, key) => el('th', {
    className: quality === key ? 'current-col' : '', text: label, attrs: { title: quality === key ? 'This stream is on the wall' : '' },
  });
  return el('table', { className: 'streams' }, [
    el('thead', {}, [el('tr', {}, [el('th', { text: '' }), head('High (main)', 'main'), head('Standard (sub)', 'sub')])]),
    el('tbody', {}, rows.map(([label, read]) => el('tr', {}, [
      el('th', { attrs: { scope: 'row' }, text: label }),
      el('td', { text: read(camera.main) || '-' }),
      el('td', { text: read(camera.sub) || '-' }),
    ]))),
  ]);
}

function copyLine(text) {
  const button = el('button', { className: 'icon-btn', attrs: { type: 'button', title: 'Copy', 'aria-label': 'Copy address' } }, [icon('copy', { size: 15 })]);
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.replaceChildren(icon('check-circle', { size: 15 }));
      setTimeout(() => button.replaceChildren(icon('copy', { size: 15 })), COPY_FEEDBACK_MS);
    } catch {
      button.title = 'Copy failed: select the text instead';
    }
  });
  return el('div', { className: 'copy-line' }, [el('code', { text }), button]);
}

/**
 * The camera name as an editable title: shows the name with a "Rename" button, which swaps to
 * an input + Save/Cancel. onRename(cameraNo, name) writes to the recorder; the parent re-renders.
 * @param {object} camera @param {boolean} canEdit @param {(cameraNo: number, name: string) => Promise<void>} onRename
 * @param {string} [editReason]  why renaming is off for this recorder: the button shows, disabled, with it
 */
function cameraTitle(camera, canEdit, onRename, editReason = '') {
  const title = el('div', { className: 'panel-title' });
  const channel = () => el('span', { className: 'muted', text: `Camera ${pad2(camera.cameraNo)}` });

  function showEdit() {
    const input = el('input', { className: 'name-input', attrs: { type: 'text', maxlength: '63', value: camera.name, 'aria-label': 'Camera name' } });
    const status = el('span', { className: 'name-status' });
    const cancel = () => showView();
    const save = async () => {
      const value = input.value.trim();
      if (!value || value === camera.name) return cancel();
      input.disabled = true; status.className = 'name-status'; status.textContent = 'Saving…';
      try {
        await onRename(camera.cameraNo, value); // parent re-renders with the new name
      } catch (err) {
        input.disabled = false; status.className = 'name-status error'; status.textContent = err.message; input.focus();
      }
      return undefined;
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); else if (e.key === 'Escape') cancel(); });
    title.replaceChildren(el('div', { className: 'name-edit' }, [
      input,
      el('button', { className: 'btn btn-sm btn-primary', attrs: { type: 'button' }, on: { click: save } }, ['Save']),
      el('button', { className: 'icon-btn', attrs: { type: 'button', title: 'Cancel', 'aria-label': 'Cancel' }, on: { click: cancel } }, [icon('x', { size: 14 })]),
      status,
    ]));
    input.focus(); input.select();
  }

  function showView() {
    const children = [el('strong', { text: camera.name }), channel()];
    if (canEdit && onRename) {
      const blocked = Boolean(editReason);
      children.push(el('button', {
        className: 'btn btn-quiet btn-sm title-rename',
        attrs: {
          type: 'button', title: blocked ? editReason : 'Rename this camera on the recorder',
          ...(blocked ? { 'aria-disabled': 'true' } : {}),
        },
        on: blocked ? {} : { click: showEdit },
      }, ['Rename']));
    }
    title.replaceChildren(...children);
  }

  showView();
  return title;
}

const QUALITY_NAMES = Object.freeze({ sub: 'Standard', main: 'High' });

/**
 * Camera details: name (renamable), recorder, state and picture actions. Streams, addresses
 * and the RTSP link only in admin mode.
 * @param {HTMLElement} body @param {HTMLElement} meta
 * @param {{ nvr: object|null, camera: object|null, quality: 'main'|'sub', isSingle: boolean, onExpand?: () => void,
 *   canEdit?: boolean, onRename?: (cameraNo: number, name: string) => Promise<void>, isAdmin?: boolean,
 *   isStandalone?: boolean, onShare?: () => void }} view  isStandalone: a camera added on its own, with no recorder in between
 *   onShare: "Show QR", to open this camera on a phone
 */
export function renderCamera(body, meta, {
  nvr, camera, quality, isSingle, onExpand, canEdit = false, editReason = '', onRename, isAdmin = false, isStandalone = false, abilities = null,
  onShare,
}) {
  meta.textContent = '';
  if (!nvr || !camera) { body.replaceChildren(placeholder('This camera is no longer on the recorder.')); return; }
  const state = onlineState(camera.online);
  meta.replaceChildren(el('span', { className: `state ${state}`, text: state[0].toUpperCase() + state.slice(1) }));
  const shown = camera[quality];
  const action = (iconName, label, handler) => el('button', { className: 'btn btn-sm', attrs: { type: 'button' }, on: { click: handler } }, [icon(iconName, { size: 14 }), label]);
  const technical = isAdmin ? [
    facts([
      ['IP address', camera.ipAddress ? mono(camera.ipAddress) : 'Not reported'],
      ['Port', camera.port ? mono(String(camera.port)) : ''],
      ['Protocol', camera.protocol],
    ]),
    group('Streams', streamsTable(camera, quality)),
    // Recorders at another site have no RTSP address this computer could open.
    nvr.host ? group('RTSP address (shown stream)', copyLine(rtspAddress(nvr, shown)),
      el('p', { className: 'hint', text: `Open it in VLC (Media, Open Network Stream). It asks for the ${isStandalone ? 'camera' : 'recorder'} user name and password.` })) : null,
  ] : [];
  body.replaceChildren(...[
    cameraTitle(camera, canEdit, onRename, editReason),
    facts([
      ['Recorder', isStandalone ? '' : nvr.name],
      ['Quality', `${QUALITY_NAMES[quality]}${shown?.width && shown?.height ? ` (${shown.width}×${shown.height})` : ''}`],
    ]),
    abilities ? group('What this camera can do', facts(abilityFacts(abilities))) : null,
    state === 'offline'
      ? el('div', { className: 'note' }, [icon('warning'), el('span', {
        text: isStandalone ? 'The camera sends no picture. Check its power and cable.' : 'The recorder gets no picture from this camera. Check its power and cable.',
      })])
      : el('div', { className: 'actions' }, [
        action('camera', 'Save picture', () => downloadSnapshot(nvr.id, camera)),
        action('arrow-square-out', 'Open picture', () => openSnapshot(nvr.id, camera)),
        onExpand ? action(isSingle ? 'corners-in' : 'corners-out', isSingle ? 'Back to grid' : 'Enlarge', onExpand) : null,
        onShare ? action('qr-code', 'Show QR', onShare) : null,
      ]),
    /265/.test(shown?.codec ?? '') ? el('div', { className: 'note' }, [
      icon('info'), el('span', { text: 'Some browsers can\'t play this camera\'s video format. If the tile stays black, choose Quality: Standard.' }),
    ]) : null,
    ...technical,
  ].filter(Boolean));
}

/** The camera's RTSP address for VLC and similar players (admin mode only). */
function rtspAddress(nvr, stream) {
  const host = String(nvr.host ?? '').includes(':') ? `[${nvr.host}]` : nvr.host;
  return `rtsp://${host}:${nvr.rtspPort}${stream.rtspPath ?? `/Streaming/Channels/${stream.id}`}`;
}
