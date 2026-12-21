import { api } from './api.js';
import { el } from './dom.js';
import { pad2 } from './format.js';
import { searchPanel } from './camera-search.js';

const $ = (id) => document.getElementById(id);
/** Protocols to offer when the recorder does not list its own (CP Plus). */
const PROTOCOLS = ['Onvif', 'CPPLUS'];
const PROTOCOL_LABELS = {
  Onvif: 'ONVIF (other brands)', ONVIF: 'ONVIF (other brands)', CPPLUS: 'CP Plus', Private: 'CP Plus / Dahua', HIKVISION: 'Hikvision',
};

function stateOf(cam) {
  if (!cam.enabled) return el('span', { className: 'state unknown', text: 'Off' });
  if (cam.online === true) return el('span', { className: 'state online', text: 'Online' });
  if (cam.online === false) return el('span', { className: 'state offline', text: 'Offline' });
  return el('span', { className: 'state unknown', text: 'Unknown' });
}

function summary(cam) {
  const parts = [
    cam.address && `${cam.address}${cam.port ? `:${cam.port}` : ''}`,
    PROTOCOL_LABELS[cam.protocol] || cam.protocol,
    cam.username && `user ${cam.username}`,
    cam.mac && `MAC ${cam.mac}`,
  ].filter(Boolean);
  return el('div', { className: 'cam-meta mono', text: parts.join('  ·  ') });
}

function field(label, input, hint) {
  return el('div', { className: 'field' }, [el('label', { text: label, attrs: { for: input.id } }), input, hint ? el('small', { text: hint }) : null]);
}

const input = (id, attrs = {}) => el('input', { attrs: { id, autocomplete: 'off', ...attrs } }, []);

/**
 * Edit form for one channel. Sends only changed fields, plus the (required) password.
 * `prefill` (from a network search) sets the starting address/port/protocol and turns the channel on.
 */
function editForm(cam, { onSave, onCancel, prefill = null }) {
  const id = (k) => `cam-${cam.channel}-${k}`;
  const start = { enabled: cam.enabled, address: cam.address, port: cam.port, protocol: cam.protocol, ...(prefill ?? {}) };
  const enabled = el('input', { attrs: { id: id('on'), type: 'checkbox' } });
  enabled.checked = start.enabled;
  const address = input(id('addr'), { placeholder: '192.168.1.64' });
  address.value = start.address;
  const port = input(id('port'), { type: 'number', min: '1', max: '65535' });
  port.value = start.port ?? '';
  const offered = cam.protocols?.length ? cam.protocols : PROTOCOLS;
  const protocol = el('select', { attrs: { id: id('proto') } },
    [...new Set([cam.protocol, start.protocol, ...offered].filter(Boolean))].map((p) => el('option', { text: PROTOCOL_LABELS[p] || p, attrs: { value: p } })));
  protocol.value = start.protocol || offered[0];
  // Some recorders (Hikvision) keep the stored password when none is typed, and cannot
  // switch a channel off from here.
  const passwordOptional = Boolean(cam.passwordOptional);
  const canToggle = cam.canToggle !== false;
  const username = input(id('user'));
  username.value = cam.username;
  const password = input(id('pass'), { type: 'password', autocomplete: 'new-password', placeholder: passwordOptional ? 'Leave blank to keep' : 'Required to save' });
  const result = el('div', { className: 'test-result span-2', attrs: { hidden: '' } });
  const save = el('button', { className: 'btn btn-primary btn-sm', text: 'Save camera', attrs: { type: 'submit' } });
  const show = (kind, text) => { result.hidden = !text; result.className = `test-result span-2 ${kind}`; result.textContent = text; };

  const submit = async (event) => {
    event.preventDefault();
    if (!password.value && !passwordOptional) { show('error', 'Type the camera\'s password: the recorder needs it to save.'); password.focus(); return; }
    const patch = password.value ? { password: password.value } : {};
    if (enabled.checked !== cam.enabled) patch.enabled = enabled.checked;
    if (address.value.trim() !== cam.address) patch.address = address.value.trim();
    if (port.value.trim() !== '' && Number(port.value) !== cam.port) patch.port = Number(port.value);
    if (protocol.value !== cam.protocol) patch.protocol = protocol.value;
    if (username.value.trim() !== cam.username) patch.username = username.value.trim();
    if (!Object.keys(patch).length) { show('error', 'Nothing changed.'); return; }
    show('pending', 'Saving to the recorder…');
    save.disabled = true;
    try {
      await onSave(patch);
    } catch (err) {
      show('error', err.message);
      save.disabled = false;
    }
  };

  return el('form', { className: 'cam-edit form-grid', attrs: { novalidate: '' }, on: { submit } }, [
    prefill ? el('p', { className: 'dialog-note info span-2', text: `Filled in from the search (${prefill.address}). Check the details, type the camera's password, then save.` }) : null,
    canToggle ? el('label', { className: 'check span-2', attrs: { for: enabled.id } }, [enabled, ' Use this channel']) : null,
    field('Camera address', address),
    field('Port', port),
    field('Protocol', protocol),
    field('User name', username),
    el('div', { className: 'span-2' }, [field('Camera password', password, passwordOptional
      ? 'The recorder never shows the stored password. Leave it blank to keep it.'
      : 'The recorder never shows the stored password, so type it to save.')]),
    result,
    el('div', { className: 'dialog-actions span-2' }, [
      el('button', { className: 'btn btn-quiet btn-sm', text: 'Cancel', attrs: { type: 'button' }, on: { click: onCancel } }),
      save,
    ]),
  ]);
}

/**
 * The "Cameras" dialog: lists each channel's IP camera and edits one at a time.
 * @param {{ onSaved?: (nvrId: string) => void }} [opts]
 * @returns {{ open: (nvr: object, wallNames?: Map<number, string>, opts?: { editReason?: string }) => Promise<void> }}
 */
export function createCamerasDialog({ onSaved } = {}) {
  const dialog = $('cameras-dialog');
  const list = $('cameras-list');
  const searchBox = $('cameras-search');
  let nvrId = null;
  let cams = [];
  let editing = null;
  let flash = null;
  let prefill = null;
  let search = { status: 'idle', results: [], error: '' };
  let names = new Map();
  let editReason = ''; // why camera edits are off for this recorder ('' when they are on)

  async function runSearch() {
    const forId = nvrId;
    search = { status: 'running', results: [], error: '' };
    renderSearch();
    try {
      const results = await api.searchCameras(forId);
      if (forId !== nvrId) return;
      search = { status: 'done', results, error: '' };
    } catch (err) {
      if (forId !== nvrId) return;
      search = { status: 'error', results: [], error: err.message };
    }
    renderSearch();
  }

  function useDevice(device, channel) {
    const cam = cams.find((c) => c.channel === channel);
    if (!cam || editReason) return;
    editing = channel;
    flash = null;
    prefill = { enabled: true, address: device.address, port: device.port ?? cam.port, protocol: device.protocol };
    render();
    list.querySelector('.cam-card.editing')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  function renderSearch() {
    searchBox.replaceChildren(searchPanel(search, cams, { onSearch: runSearch, onUse: useDevice }));
  }

  function card(cam) {
    const isEditing = editing === cam.channel;
    return el('article', { className: `cam-card${cam.enabled ? '' : ' off'}${isEditing ? ' editing' : ''}` }, [
      el('div', { className: 'cam-head' }, [
        el('span', { className: 'cam-ch mono', text: pad2(cam.channel) }),
        el('span', { className: 'cam-title' }, [
          el('strong', { className: 'cam-model', text: names.get(cam.channel) || `Camera ${cam.channel}` }),
          el('span', { className: 'cam-sub', text: cam.enabled ? (cam.model || 'Camera') : 'No camera connected' }),
        ]),
        stateOf(cam),
        flash === cam.channel ? el('span', { className: 'cam-saved', text: 'Saved' }) : null,
        editReason ? el('button', {
          className: 'btn btn-quiet btn-sm cam-toggle', text: 'Edit', attrs: { type: 'button', title: editReason, 'aria-disabled': 'true' },
        }) : el('button', {
          className: 'btn btn-quiet btn-sm cam-toggle', text: isEditing ? 'Close' : 'Edit', attrs: { type: 'button' },
          on: { click: () => { editing = isEditing ? null : cam.channel; flash = null; prefill = null; render(); } },
        }),
      ]),
      cam.address && cam.address !== '192.168.0.0' ? summary(cam) : null,
      cam.issues?.length ? el('ul', { className: 'cam-issues' }, cam.issues.map((t) => el('li', { text: t }))) : null,
      isEditing ? editForm(cam, {
        prefill: prefill && editing === cam.channel ? prefill : null,
        onCancel: () => { editing = null; prefill = null; render(); },
        onSave: async (patch) => {
          const updated = await api.setCameraConfig(nvrId, cam.channel, patch);
          cams = cams.map((c) => (c.channel === cam.channel ? updated : c));
          editing = null;
          prefill = null;
          flash = cam.channel;
          render();
          onSaved?.(nvrId);
        },
      }) : null,
    ]);
  }

  function render() {
    const note = editReason ? el('p', { className: 'dialog-note info', text: editReason }) : null;
    list.replaceChildren(...[note, ...cams.map(card)].filter(Boolean));
    renderSearch();
    const target = prefill
      ? list.querySelector('.cam-card.editing input[type=password]')
      : list.querySelector('.cam-card.editing input:not([type=checkbox])');
    target?.focus({ preventScroll: Boolean(prefill) });
  }

  /**
   * @param {object} nvr
   * @param {Map<number, string>} [wallNames]  camera names as shown on the wall, by camera number
   * @param {{ editReason?: string }} [opts]  editReason: camera edits are off for this recorder, and why
   */
  async function open(nvr, wallNames = new Map(), { editReason: reason = '' } = {}) {
    nvrId = nvr.id;
    editReason = reason;
    names = wallNames;
    editing = null;
    flash = null;
    prefill = null;
    search = { status: 'idle', results: [], error: '' };
    searchBox.replaceChildren();
    $('cameras-title').textContent = `Cameras on ${nvr.name}`;
    list.replaceChildren(el('p', { className: 'cam-empty', text: 'Reading cameras from the recorder…' }));
    dialog.showModal();
    try {
      cams = await api.getCameraConfigs(nvr.id);
      if (!cams.length) { list.replaceChildren(el('p', { className: 'cam-empty', text: 'This recorder reported no camera channels.' })); return; }
      render();
    } catch (err) {
      list.replaceChildren(el('div', { className: 'test-result error', text: err.message }));
    }
  }

  $('cameras-close').addEventListener('click', () => dialog.close());
  return { open };
}
