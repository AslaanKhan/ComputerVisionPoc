// Settings › "This PC" in the desktop app: starting with Windows, windows for more screens, updates, and
// the recorders kept only on this PC.
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { confirmDialog } from '../ui-kit.js';
import { removeOrAsk } from '../remove-recorder.js';
import { desktopApi } from './desktop-api.js';
import { openPublish } from './publish-dialog.js';

/** The part that talks to recorders here starts after the windows: asked again until it runs. */
const ENGINE_RETRY_MS = 3000;
/** How often a download's progress is read. */
const DOWNLOAD_LOOK_MS = 1000;

const button = (text, onClick, { iconName, className = 'btn btn-sm' } = {}) => el('button', { className, attrs: { type: 'button' }, on: { click: onClick } }, [iconName ? icon(iconName, { size: 14 }) : null, text].filter(Boolean));

/** What the update line says. @param {object|null} update @returns {string} */
export function updateText(update) {
  if (!update) return '';
  if (update.stage === 'available') return `Version ${update.version} is ready to install.`;
  if (update.stage === 'downloading') return `Downloading version ${update.version}… ${update.percent ?? 0}%`;
  if (update.stage === 'failed') return `The update didn't work: ${update.error}`;
  return update.checkedAt ? 'This is the newest version.' : '';
}

/**
 * @param {import('../app-info.js').DesktopInfo} info
 * @param {{ onChanged?: () => void, onEdit?: (nvr: object) => void, client?: typeof desktopApi }} [deps]
 * @returns {{ node: HTMLElement, refresh: () => Promise<void> }}
 */
export function pcSettings(info, { onChanged = () => {}, onEdit = () => {}, client = desktopApi } = {}) {
  const status = el('p', { className: 'muted', attrs: { role: 'status' } });
  const engine = el('p', { className: 'notice error', attrs: { hidden: '' } });
  const recorders = el('div', { className: 'pc-recorders' });
  const updateLine = el('div', { className: 'settings-row' });
  const toggle = el('input', { className: 'diag-switch-input', attrs: { type: 'checkbox', role: 'switch', id: 'pc-start-switch' }, on: { change: save } });

  async function save() {
    try { toggle.checked = (await client.saveSettings({ startWithWindows: toggle.checked })).startWithWindows; } catch (err) { toggle.checked = !toggle.checked; status.textContent = err.message; }
  }

  const changed = () => { onChanged(); load(); };
  async function remove(nvr) {
    const isOk = await confirmDialog({ title: `Remove ${nvr.name} from this PC?`, text: `Its password and earlier settings kept on this PC are deleted.${nvr.serverId ? ' It stays on our server and plays through it.' : ''} If you used “Watch from anywhere” and want the earlier settings back, choose “Put it back” first.`, confirmLabel: 'Remove from this PC', danger: true });
    if (!isOk) return;
    try { await removeOrAsk(nvr); } catch (err) { status.textContent = err.message; return; }
    changed();
  }

  function renderRecorders(items) {
    if (!items.length) { recorders.replaceChildren(el('p', { className: 'muted', text: 'No recorder is kept on this PC. Add one on this network and its video comes straight here.' })); return; }
    recorders.replaceChildren(el('ul', { className: 'settings-list' }, items.map((nvr) => el('li', { className: 'settings-item pc-recorder' }, [
      icon('hard-drives', { size: 20 }),
      el('div', { className: 'settings-item-text' }, [el('strong', { text: nvr.name }), el('span', { className: 'muted', text: `${nvr.serverId ? 'Also on our server' : 'Only on this PC'}${nvr.needsPassword || nvr.loginRefused ? '. Its password must be typed again: choose Edit' : ''}` })]),
      el('div', { className: 'pc-recorder-actions' }, [
        nvr.deviceKind === 'camera' ? null : button(nvr.serverId ? 'Connection…' : 'Watch from anywhere…', () => openPublish(nvr, { onChanged: changed }), { iconName: 'globe-simple' }),
        button('Edit…', () => onEdit(nvr)), button('Remove…', () => remove(nvr)),
      ].filter(Boolean)),
    ]))));
  }

  let following = null;
  function renderUpdate(update) {
    clearTimeout(following);
    if (update?.stage === 'downloading') following = setTimeout(load, DOWNLOAD_LOOK_MS);
    updateLine.hidden = !update;
    if (!update) return;
    const run = (action) => async () => { try { renderUpdate(await action()); } catch (err) { status.textContent = err.message; } };
    updateLine.replaceChildren(
      update.stage === 'downloading' ? el('span', { className: 'add-spinner', attrs: { 'aria-hidden': 'true' } }) : update.stage === 'available' ? button('Install and restart', run(client.installUpdate), { iconName: 'download-simple', className: 'btn btn-primary btn-sm' }) : button('Check for updates', run(client.checkUpdate), { iconName: 'arrows-clockwise' }),
      el('span', { className: 'muted', text: updateText(update) }),
    );
  }

  let retry = null;
  async function load() {
    try {
      const s = await client.state();
      toggle.checked = s.startWithWindows;
      engine.hidden = s.engine.running;
      engine.textContent = `Recorders on this network can't be reached now: that part of the app is starting or stopped. ${s.engine.reason}`.trim();
      renderRecorders(s.recorders);
      renderUpdate(s.update);
      clearTimeout(retry);
      if (!s.engine.running) retry = setTimeout(load, ENGINE_RETRY_MS);
    } catch (err) { status.textContent = err.message; }
  }
  load();

  const node = el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'settings-pc-title' } }, [
    el('div', { className: 'home-block-head' }, [el('h2', { text: 'This PC', attrs: { id: 'settings-pc-title' } }), el('span', { className: 'muted', text: `Version ${info.version}` })]),
    engine,
    el('div', { className: 'settings-row' }, [
      el('label', { className: 'diag-switch', attrs: { for: 'pc-start-switch' } }, [toggle, el('span', { className: 'diag-switch-track', attrs: { 'aria-hidden': 'true' } }), el('span', { className: 'diag-switch-label', text: 'Start with Windows' })]),
    ]),
    el('div', { className: 'settings-row' }, [button('New window', () => client.openWindow().catch((err) => { status.textContent = err.message; }), { iconName: 'app-window' }), el('p', { className: 'muted', text: 'For another screen. Open windows come back where they were the next time.' })]),
    updateLine,
    el('h3', { text: 'Recorders on this network' }),
    el('p', { className: 'muted', text: "Kept only on this PC, for whoever signs in on it. Watching them directly isn't noted in the server's activity log." }),
    recorders, status,
  ]);
  return { node, refresh: load };
}
