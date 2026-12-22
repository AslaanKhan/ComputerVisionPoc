/** Sessions and devices: where this account is signed in; sign one out, or all the others. */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { confirmDialog } from '../ui-kit.js';
import { authErrorMessage } from '../auth/auth-copy.js';
import { messageLine } from '../auth/form-kit.js';
import { accountBlock } from './block.js';
import { sessionRows } from './account-model.js';

/** One session: device, when and where; a Sign out button unless it is this one. */
function sessionRow(r, onSignOut) {
  return el('li', { className: 'settings-item account-session' }, [
    icon(/iPhone|Android/.test(r.device) ? 'device-mobile' : 'devices', { size: 20 }),
    el('div', { className: 'settings-item-text' }, [
      el('strong', { text: r.device }),
      el('span', { className: 'muted', text: [r.seen, r.where].filter(Boolean).join(' · ') }),
    ]),
    r.current
      ? el('span', { className: 'chip', text: 'This device' })
      : el('button', { className: 'btn btn-quiet btn-sm', text: 'Sign out', attrs: { type: 'button', 'aria-label': `Sign out ${r.device}` }, on: { click: () => onSignOut(r) } }),
  ]);
}

/** "Sign out everywhere else": every other session ends; this one stays (spec §10.3). */
function everywhereButton({ authApi, confirm, message, load }) {
  const onClick = async () => {
    const yes = await confirm({
      title: 'Sign out everywhere else?',
      text: 'This signs you out on every other device and browser. You stay signed in here.',
      confirmLabel: 'Sign out everywhere else', danger: true,
    });
    if (!yes) return;
    try {
      await authApi.revokeAll();
      message.info('Signed out everywhere else.');
      await load();
    } catch (err) {
      message.error(authErrorMessage(err));
    }
  };
  return el('button', { className: 'btn btn-sm', attrs: { type: 'button' }, on: { click: onClick } }, [
    icon('sign-out', { size: 14 }), el('span', { text: 'Sign out everywhere else' }),
  ]);
}

/**
 * @param {{ authApi: object, confirm?: typeof confirmDialog, now?: () => number }} deps
 * @returns {{ node: HTMLElement, load: () => Promise<void> }}
 */
export function sessionsBlock({ authApi, confirm = confirmDialog, now = Date.now }) {
  const message = messageLine();
  const list = el('ul', { className: 'settings-list account-sessions', attrs: { 'aria-busy': 'true' } });

  async function signOutOne(r) {
    try {
      await authApi.revokeSession(r.id);
      message.info(`Signed out ${r.device}.`);
      await load();
    } catch (err) {
      message.error(authErrorMessage(err));
    }
  }
  async function load() {
    list.setAttribute('aria-busy', 'true');
    try {
      const rows = sessionRows(await authApi.sessions(), now());
      list.replaceChildren(...(rows.length ? rows.map((r) => sessionRow(r, signOutOne)) : [el('li', { className: 'muted', text: 'No sessions to show.' })]));
    } catch (err) {
      message.error(authErrorMessage(err));
    } finally {
      list.setAttribute('aria-busy', 'false');
    }
  }

  const node = accountBlock({
    title: 'Where you\'re signed in',
    lead: 'If you see a device you don\'t know, sign it out and change your password.',
    head: [everywhereButton({ authApi, confirm, message, load })],
    children: [list, message.node],
  });
  return { node, load };
}
