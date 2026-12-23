// Settings › "Updates" in the desktop app: the version here, looking for a newer one, what is in it, and when
// it is installed. Nobody ever downloads or removes the app by hand for a new version.
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { contentDialog } from '../ui-kit.js';
import { notesList, showUpdatedBar } from './release-notes.js';

const MODES = Object.freeze([
  ['close', 'By itself, when I close the app'],
  ['night', 'By itself, also at night (2 to 5) when nobody uses this PC'],
  ['ask', 'Only when I choose to'],
]);
const MODE_HELP = Object.freeze({
  close: 'Downloaded in the background. The app never closes by itself.',
  night: 'For a screen that is always on. The app closes for about a minute and opens again as it was.',
  ask: 'You are told when there is a new version. Security fixes wait for you too.',
});

/** What the update line says. @param {object|null} update @returns {string} */
export function updateText(update) {
  if (!update) return '';
  if (update.stage === 'available') return `Version ${update.version} is ready to install.`;
  if (update.stage === 'ready') return `Version ${update.version} is downloaded. ${update.mode === 'ask' ? 'Install it when it suits you.' : 'It installs when you close the app, or now.'}`;
  if (update.stage === 'downloading') return `Downloading version ${update.version}… ${update.percent ?? 0}%`;
  if (update.stage === 'failed') return `The update didn't work: ${update.error}`;
  return update.checkedAt ? `This is the newest version. Checked ${new Date(update.checkedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}.` : 'Checked by itself a few times a day.';
}

/**
 * @param {{ version: string }} info
 * @param {{ client: any, onLook: () => void }} deps  onLook: read the state again soon (a download is under way)
 * @returns {{ node: HTMLElement, render: (state: { update: object|null, whatsNew?: object|null }) => void }}
 */
export function updatesBlock(info, { client, onLook }) {
  const line = el('p', { attrs: { role: 'status' } });
  const action = el('div', { className: 'settings-row' });
  const trouble = el('p', { className: 'notice error', attrs: { hidden: '' } });
  const news = el('div', {});
  const help = el('p', { className: 'muted', attrs: { id: 'app-update-help' } });
  const choice = el('select', { attrs: { id: 'app-update-mode', 'aria-describedby': 'app-update-help' }, on: { change: choose } }, MODES.map(([value, text]) => el('option', { text, attrs: { value } })));
  let shown = '';
  let now = null;

  const failed = (err) => { trouble.textContent = err.message; trouble.hidden = false; };
  const openNotes = (body, version) => contentDialog({ title: `What's new in version ${version}`, body });
  async function choose() {
    try { render({ update: (await client.saveSettings({ updateMode: choice.value })).update }); } catch (err) { choice.value = now?.mode ?? 'close'; failed(err); }
  }
  const run = (ask) => async (e) => {
    const button = e?.currentTarget;
    if (button) button.disabled = true;
    try { render({ update: await ask() }); } catch (err) { failed(err); }
    if (button) button.disabled = false;
  };
  async function openAll() {
    try { await openNotes(notesList((await client.whatsNew()).notes), info.version); } catch (err) { failed(err); }
  }
  const button = (text, iconName, onClick, className = 'btn btn-sm') => el('button', { className, attrs: { type: 'button' }, on: { click: onClick } }, [icon(iconName, { size: 14 }), el('span', { text })]);

  function render({ update, whatsNew = null }) {
    showUpdatedBar(whatsNew, { onSeen: () => client.whatsNewSeen().catch(() => undefined), onOpen: openNotes });
    now = update;
    node.hidden = !update;
    if (!update) return;
    const hasOffer = update.stage === 'available' || update.stage === 'ready';
    if (update.stage === 'downloading') onLook();
    line.textContent = updateText(update);
    trouble.hidden = !update.notInstalled;
    if (update.notInstalled) trouble.textContent = `Version ${update.notInstalled} was started but did not install. Choose “Install and restart” to try again; “Find out what is wrong” below says more.`;
    action.replaceChildren(...[
      update.stage === 'downloading' ? el('span', { className: 'add-spinner', attrs: { 'aria-hidden': 'true' } }) : null,
      hasOffer ? button('Install and restart', 'download-simple', run(client.installUpdate), 'btn btn-primary btn-sm') : null,
      update.stage === 'downloading' ? null : button('Check for updates', 'arrows-clockwise', run(client.checkUpdate)),
      button('What\'s new', 'scroll', openAll),
    ].filter(Boolean));
    const offered = update.stage === 'none' || update.stage === 'failed' ? [] : update.notes ?? [];
    const signature = JSON.stringify(offered);
    if (signature !== shown) {
      shown = signature;
      news.replaceChildren(...(offered.length ? [
        update.hasSecurityFix ? el('p', { className: 'app-security' }, [icon('shield-check', { size: 16 }), el('span', { text: 'Includes a security fix. Install it soon.' })]) : null, notesList(offered),
      ].filter(Boolean) : []));
    }
    choice.value = update.mode ?? 'close';
    help.textContent = MODE_HELP[choice.value] ?? '';
  }

  const node = el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'settings-updates-title', hidden: '' } }, [
    el('div', { className: 'home-block-head' }, [el('h2', { text: 'Updates', attrs: { id: 'settings-updates-title' } }), el('span', { className: 'muted', text: `Version ${info.version}` })]),
    line, trouble, news, action,
    el('div', { className: 'field' }, [el('label', { text: 'Install updates', attrs: { for: 'app-update-mode' } }), choice]),
    help,
  ]);
  return Object.freeze({ node, render });
}
