/**
 * The Settings section: the recorders and cameras this app knows (add, edit, settings, remove,
 * through each recorder's own menu), and the choices kept in this browser.
 */
import { el } from './dom.js';
import { icon } from './icons.js';
import { recorderRows } from './home-model.js';
import { isAdmin, onAdminChange, setAdmin } from './admin.js';
import { showShortcutsHelp } from './shortcuts.js';
import { lowDelaySwitch } from './low-delay-switch.js';

const BRANDS = Object.freeze({ hikvision: 'Hikvision', cpplus: 'CP Plus', dahua: 'CP Plus / Dahua' });

/** "CP Plus · 192.168.1.64" or "Hikvision · connects from another site". */
export function whereLabel(nvr, overview) {
  const brand = BRANDS[nvr.vendor] ?? BRANDS[overview?.data?.vendor] ?? '';
  // Without recorders.manage the server sends no address: only how the recorder is reached.
  const hidden = nvr.host === undefined && nvr.registrationId === undefined;
  const where = hidden ? (nvr.connection === 'direct' ? '' : 'connects from another site')
    : nvr.host || `connects from another site (ID ${nvr.registrationId || '—'})`;
  return [brand, where].filter(Boolean).join(' · ');
}

function adminSwitch() {
  const input = el('input', {
    className: 'diag-switch-input',
    attrs: { type: 'checkbox', role: 'switch', id: 'settings-admin-switch', 'aria-describedby': 'settings-admin-help' },
    on: { change: (e) => setAdmin(e.target.checked) },
  });
  input.checked = isAdmin();
  onAdminChange((on) => { input.checked = on; });
  return el('div', { className: 'settings-row', attrs: { 'data-perm': 'recorders.manage settings.write platform.diagnostics' } }, [
    el('label', { className: 'diag-switch', attrs: { for: 'settings-admin-switch' } }, [
      input,
      el('span', { className: 'diag-switch-track', attrs: { 'aria-hidden': 'true' } }),
      el('span', { className: 'diag-switch-label', text: 'Show technical tools' }),
    ]),
    el('p', { className: 'muted', attrs: { id: 'settings-admin-help' }, text: 'For installers: addresses, stream details, logs, reconnect and the command console.' }),
  ]);
}

/**
 * @param {HTMLElement} root
 * @param {{ onAdd: () => void, onMenu: (nvr: object, anchor: HTMLElement) => void }} handlers
 */
export function createSettingsPage(root, { onAdd, onMenu }) {
  const list = el('div', { className: 'settings-recorders' });
  let signature = '';

  root.replaceChildren(el('div', { className: 'page settings' }, [
    el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'settings-recorders-title' } }, [
      el('div', { className: 'home-block-head' }, [
        el('h2', { text: 'Recorders and cameras', attrs: { id: 'settings-recorders-title' } }),
        el('button', { className: 'btn btn-primary btn-sm', attrs: { type: 'button', 'data-perm': 'recorders.manage' }, on: { click: onAdd } }, [icon('plus', { size: 14 }), 'Add recorder or camera']),
      ]),
      list,
    ]),
    el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'settings-browser-title' } }, [
      el('div', { className: 'home-block-head' }, [el('h2', { text: 'This browser', attrs: { id: 'settings-browser-title' } })]),
      adminSwitch(),
      lowDelaySwitch(),
      el('div', { className: 'settings-row' }, [
        el('button', { className: 'btn btn-sm', attrs: { type: 'button' }, on: { click: showShortcutsHelp } }, [icon('keyboard', { size: 14 }), 'Keyboard shortcuts']),
        el('p', { className: 'muted', text: 'Layouts, pages, full screen and pause, from the keyboard on Live.' }),
      ]),
    ]),
  ]));

  function render(s) {
    const rows = recorderRows(s);
    // Tooltips (how fast the recorder answered) change with every check: not worth a rebuild.
    const sig = JSON.stringify([rows.map(({ title, ...rest }) => rest), s.nvrs, s.nvrsLoaded]);
    if (sig === signature) return;
    signature = sig;
    if (!s.nvrsLoaded) { list.replaceChildren(el('p', { className: 'muted', text: 'Loading…' })); return; }
    if (!rows.length) { list.replaceChildren(el('p', { className: 'muted', text: 'No recorders yet. Add the recorder your cameras are connected to.' })); return; }
    list.replaceChildren(el('ul', { className: 'settings-list' }, rows.map((row) => {
      const nvr = s.nvrs.find((n) => n.id === row.id);
      return el('li', { className: 'settings-item' }, [
        icon(row.isCamera ? 'video-camera' : 'hard-drives', { size: 20 }),
        el('div', { className: 'settings-item-text' }, [
          el('strong', { text: row.name }),
          el('span', { className: 'muted', text: whereLabel(nvr, s.overview[row.id]) }),
        ]),
        el('span', { className: `state ${row.tone}`, text: row.label, attrs: { title: row.title } }),
        el('button', {
          className: 'icon-btn', attrs: { type: 'button', 'aria-haspopup': 'menu', 'aria-label': `Options for ${row.name}`, title: 'Edit, settings, remove' },
          on: { click: (e) => onMenu(nvr, e.currentTarget) },
        }, [icon('dots-three')]),
      ]);
    })));
  }

  return Object.freeze({ render });
}
