/**
 * The account page (#/account, spec §13): profile, password, two-step sign-in, passkeys (only
 * once the server has a domain), where you're signed in, and your organisations.
 */
import { el } from '../dom.js';
import { authErrorMessage } from '../auth/auth-copy.js';
import { setSession } from '../auth/session.js';
import { passkeysOffered } from '../auth/webauthn-client.js';
import { accountBlock } from './block.js';
import { mfaBlock } from './mfa-block.js';
import { passkeysBlock } from './passkeys-block.js';
import { passwordBlock } from './password-block.js';
import { profileBlock } from './profile-block.js';
import { sessionsBlock } from './sessions-block.js';

/** My organisations, with my role in each. @param {object} me */
function orgsBlock(me) {
  const orgs = Array.isArray(me.orgs) ? me.orgs : [];
  if (!orgs.length) return null;
  return accountBlock({
    title: 'Your organisations',
    children: [el('ul', { className: 'settings-list' }, orgs.map((o) => el('li', { className: 'settings-item account-org' }, [
      el('div', { className: 'settings-item-text' }, [el('strong', { text: o.name }), el('span', { className: 'muted', text: o.role ?? '' })]),
      o.isActive ? el('span', { className: 'chip', text: 'Current' }) : null,
    ])))],
  });
}

/**
 * @param {HTMLElement} root  the #section-account panel
 * @param {{ authApi: object, me: object, passkeys?: boolean, deps?: object }} opts
 *   passkeys: known availability (tests); deps: passed to the blocks (confirm, prompt, createPasskey, now)
 * @returns {{ enter: () => Promise<void>, render: (me: object) => void }}
 */
export function createAccountPage(root, { authApi, me: firstMe, passkeys, deps = {} }) {
  let me = firstMe;
  let offered = passkeys;

  async function refresh() {
    try {
      me = await authApi.me();
      setSession({ mode: 'signed-in', me });
    } catch (err) {
      root.querySelector('.account-page-message')?.replaceChildren(el('span', { text: authErrorMessage(err) }));
    }
    render(me);
  }

  function render(current) {
    me = current;
    const sessions = sessionsBlock({ authApi, ...deps });
    const keys = offered ? passkeysBlock({ authApi, ...deps }) : null;
    root.replaceChildren(el('div', { className: 'page account-page' }, [
      el('p', { className: 'account-page-message auth-message error', attrs: { 'aria-live': 'polite' } }),
      el('div', { className: 'account-grid' }, [
        profileBlock({ me, authApi, onChanged: refresh }),
        passwordBlock({ me, authApi }),
        mfaBlock({ me, authApi, onChanged: refresh, ...deps }),
        keys?.node ?? null,
        sessions.node,
        orgsBlock(me),
      ]),
    ]));
    sessions.load();
    keys?.load();
  }

  return Object.freeze({
    render,
    /** Called each time the page is shown: reads the latest profile and sessions. */
    async enter() {
      if (offered === undefined) offered = await passkeysOffered(authApi);
      await refresh();
    },
  });
}
