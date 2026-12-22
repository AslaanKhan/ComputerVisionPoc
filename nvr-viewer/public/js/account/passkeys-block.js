/**
 * Passkeys: sign in with the phone's or computer's lock instead of a password. They need a real
 * domain, so this block is left out entirely until the server says passkeys are available.
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { confirmDialog, promptDialog } from '../ui-kit.js';
import { authErrorMessage } from '../auth/auth-copy.js';
import { messageLine } from '../auth/form-kit.js';
import { createPasskey as browserCreatePasskey } from '../auth/webauthn-client.js';
import { accountBlock } from './block.js';
import { itemsOf, lastSeenText } from './account-model.js';

/** One passkey with Rename and Remove. @param {object} p @param {{ rename: Function, remove: Function }} on */
function passkeyRow(p, on) {
  const name = p.name || 'Passkey';
  return el('li', { className: 'settings-item' }, [
    icon('fingerprint', { size: 20 }),
    el('div', { className: 'settings-item-text' }, [
      el('strong', { text: name }),
      el('span', { className: 'muted', text: p.lastUsedAt ? `Last used ${lastSeenText(p.lastUsedAt).toLowerCase()}` : 'Not used yet' }),
    ]),
    el('div', { className: 'account-row-actions' }, [
      el('button', { className: 'btn btn-quiet btn-sm', text: 'Rename', attrs: { type: 'button', 'aria-label': `Rename ${name}` }, on: { click: () => on.rename(p, name) } }),
      el('button', { className: 'btn btn-quiet btn-sm', text: 'Remove', attrs: { type: 'button', 'aria-label': `Remove ${name}` }, on: { click: () => on.remove(p, name) } }),
    ]),
  ]);
}

/**
 * @param {{ authApi: object, createPasskey?: (options: object) => Promise<object>,
 *   confirm?: typeof confirmDialog, prompt?: typeof promptDialog }} deps
 * @returns {{ node: HTMLElement, load: () => Promise<void> }}
 */
export function passkeysBlock({ authApi, createPasskey = browserCreatePasskey, confirm = confirmDialog, prompt = promptDialog }) {
  const message = messageLine();
  const list = el('ul', { className: 'settings-list' });

  const act = async (fn, done) => {
    try {
      await fn();
      if (done) message.info(done);
      await load();
    } catch (err) {
      message.error(err?.name === 'NotAllowedError' ? 'No passkey was made.' : authErrorMessage(err));
    }
  };
  const handlers = {
    rename: async (p, name) => {
      const next = await prompt({ title: 'Rename passkey', label: 'Name', value: name, confirmLabel: 'Save', maxLength: 60 });
      if (next) await act(() => authApi.renamePasskey(p.id, next));
    },
    remove: async (p, name) => {
      const yes = await confirm({ title: `Remove ${name}?`, text: 'You won\'t be able to sign in with it any more.', confirmLabel: 'Remove', danger: true });
      if (yes) await act(() => authApi.deletePasskey(p.id), 'Passkey removed.');
    },
    add: async () => {
      const name = await prompt({ title: 'Add a passkey', label: 'Name', value: 'My passkey', confirmLabel: 'Continue', hint: 'So you can tell your passkeys apart, for example "Work laptop".', maxLength: 60 });
      if (name) await act(async () => authApi.passkeyRegister(await createPasskey(await authApi.passkeyRegisterOptions()), name), 'Passkey added.');
    },
  };
  async function load() {
    try {
      const items = itemsOf(await authApi.passkeys());
      list.replaceChildren(...(items.length ? items.map((p) => passkeyRow(p, handlers)) : [el('li', { className: 'muted', text: 'No passkeys yet.' })]));
    } catch (err) {
      message.error(authErrorMessage(err));
    }
  }
  const add = el('button', { className: 'btn btn-sm', attrs: { type: 'button' }, on: { click: handlers.add } }, [icon('plus', { size: 14 }), el('span', { text: 'Add a passkey' })]);
  const node = accountBlock({
    title: 'Passkeys',
    lead: 'Sign in with your fingerprint, face or screen lock instead of typing a password.',
    head: [add],
    children: [list, message.node],
  });
  return { node, load };
}
