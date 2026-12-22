/**
 * Google and Microsoft sign-in on the account page (spec §10.9, T7.4): link your account to one, or
 * unlink it. They need a real domain and the provider set up on the server, so this block is left out
 * entirely until GET /api/auth/oidc names a provider.
 *   - Link goes to GET /api/auth/oidc/:provider/start?intent=link, a page of the provider, which comes
 *     back to #/account?sso=linked or ?sso=link_failed&reason=…; that answer is shown here once.
 *     The start needs a recent sign-in and would show the browser a bare refusal, so the person
 *     confirms it's them first (the step-up dialog).
 *   - Unlink is DELETE /api/me/oidc/:provider (step-up, asked by api.js).
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { confirmDialog } from '../ui-kit.js';
import { askStepUp } from '../auth/step-up-dialog.js';
import { authErrorMessage } from '../auth/auth-copy.js';
import { messageLine } from '../auth/form-kit.js';
import { accountBlock } from './block.js';
import { itemsOf, lastSeenText } from './account-model.js';

/** The providers' names as people know them. */
export const PROVIDER_NAMES = Object.freeze({ google: 'Google', microsoft: 'Microsoft' });
const nameOf = (provider) => PROVIDER_NAMES[provider] ?? provider;

/** Why linking failed (the callback's reason; it does not say which provider). */
const LINK_FAILED = Object.freeze({
  email_unverified: 'Google or Microsoft didn\'t confirm that account\'s email address, so it can\'t be linked.',
  email_mismatch: 'That account uses a different email address. Link the one with the same email as this account.',
  taken: 'That account is already linked to someone else here.',
  already_linked: 'That sign-in is already linked to this account.',
  step_up: 'That took too long. Try linking again.',
  not_signed_in: 'You were signed out meanwhile. Sign in, then try linking again.',
});

/**
 * What the provider's return to #/account?sso=… means, in plain words. Pure, for tests.
 * @param {string} hash e.g. "#/account?sso=link_failed&reason=taken"
 * @returns {{ ok: boolean, text: string }|null} null when the address carries no answer
 */
export function linkAnswerOf(hash) {
  const query = String(hash ?? '').split('?')[1];
  if (!query) return null;
  const params = new URLSearchParams(query);
  const sso = params.get('sso');
  if (sso === 'linked') return { ok: true, text: 'Your sign-in is linked. You can now use it to sign in here.' };
  if (sso !== 'link_failed') return null;
  return { ok: false, text: LINK_FAILED[params.get('reason')] ?? 'Linking didn\'t work. Try again.' };
}

/** "Linked as ana@example.com · Linked 3 days ago", or "Not linked". */
export function linkedLine(identity, now = Date.now()) {
  if (!identity) return 'Not linked';
  const since = identity.linkedAt ? ` · Linked ${lastSeenText(identity.linkedAt, now).toLowerCase()}` : '';
  return `${identity.email ? `Linked as ${identity.email}` : 'Linked'}${since}`;
}

/** One provider with Link or Unlink. */
function providerRow(provider, identity, on, now) {
  const name = nameOf(provider);
  const action = identity
    ? el('button', { className: 'btn btn-quiet btn-sm', text: 'Unlink', attrs: { type: 'button', 'aria-label': `Unlink ${name}` }, on: { click: () => on.unlink(provider, name) } })
    : el('button', { className: 'btn btn-sm', text: 'Link', attrs: { type: 'button', 'aria-label': `Link ${name}` }, on: { click: () => on.link(provider) } });
  return el('li', { className: 'settings-item' }, [
    icon('link-simple', { size: 20 }),
    el('div', { className: 'settings-item-text' }, [el('strong', { text: name }), el('span', { className: 'muted', text: linkedLine(identity, now) })]),
    el('div', { className: 'account-row-actions' }, [action]),
  ]);
}

/**
 * @param {{ authApi: object, providers: string[], confirm?: typeof confirmDialog,
 *   confirmItsYou?: () => Promise<boolean>, go?: (url: string) => void, hash?: () => string,
 *   clearAnswer?: () => void, now?: () => number }} deps
 *   providers: from GET /api/auth/oidc; go: leaves for the provider (tests replace it)
 * @returns {{ node: HTMLElement, load: () => Promise<void> }|null} null when no provider is set up
 */
export function linkedBlock({
  authApi, providers, confirm = confirmDialog, confirmItsYou = askStepUp, go = (url) => location.assign(url),
  hash = () => location.hash, clearAnswer = () => history.replaceState(history.state, '', '#/account'), now = Date.now,
}) {
  const offered = (Array.isArray(providers) ? providers : []).filter((p) => typeof p === 'string' && p);
  if (!offered.length) return null;
  const message = messageLine();
  const list = el('ul', { className: 'settings-list' });

  const on = {
    link: async (provider) => {
      message.clear();
      if (!(await confirmItsYou())) return;
      go(`api/auth/oidc/${encodeURIComponent(provider)}/start?intent=link`);
    },
    unlink: async (provider, name) => {
      message.clear();
      const yes = await confirm({
        title: `Unlink ${name}?`, confirmLabel: 'Unlink', danger: true,
        text: `You won't be able to sign in with ${name} any more until you link it again. Your password still works.`,
      });
      if (!yes) return;
      try {
        await authApi.unlinkSignIn(provider);
        message.info(`${name} is unlinked.`);
      } catch (err) {
        message.error(authErrorMessage(err));
      }
      await load();
    },
  };

  async function load() {
    try {
      const linked = itemsOf(await authApi.linkedSignIns());
      list.replaceChildren(...offered.map((p) => providerRow(p, linked.find((i) => i.provider === p) ?? null, on, now())));
    } catch (err) {
      message.error(authErrorMessage(err));
    }
  }

  const answer = linkAnswerOf(hash());
  if (answer) {
    if (answer.ok) message.info(answer.text);
    else message.error(answer.text);
    clearAnswer();
  }
  const node = accountBlock({
    title: 'Google and Microsoft sign-in',
    lead: 'Link your account to sign in here with Google or Microsoft instead of your password.',
    children: [list, message.node],
  });
  return { node, load };
}
