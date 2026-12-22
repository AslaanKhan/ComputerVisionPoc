/**
 * The account page (#/account, spec §13): profile, password, two-step sign-in, passkeys and Google /
 * Microsoft sign-in (each only once the server has a domain and has them set up), where you're signed
 * in, and your organisations.
 */
import { el } from '../dom.js';
import { authErrorMessage } from '../auth/auth-copy.js';
import { setSession } from '../auth/session.js';
import { passkeysOffered } from '../auth/webauthn-client.js';
import { accountBlock } from './block.js';
import { linkedBlock } from './linked-block.js';
import { mfaBlock } from './mfa-block.js';
import { passkeysBlock } from './passkeys-block.js';
import { passwordBlock } from './password-block.js';
import { profileBlock } from './profile-block.js';
import { sessionsBlock } from './sessions-block.js';

/** The Google / Microsoft sign-ins set up on this server; none when it cannot say. */
async function providersOf(authApi) {
  try {
    const answer = await authApi.oidc();
    return Array.isArray(answer?.providers) ? answer.providers : [];
  } catch {
    return []; // the block stays hidden: nothing to link without the server's list
  }
}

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
 * @param {{ authApi: object, me: object, passkeys?: boolean, providers?: string[], deps?: object }} opts
 *   passkeys, providers: known availability (tests); deps: passed to the blocks (confirm, prompt,
 *   createPasskey, now, and for the linked sign-ins confirmItsYou, go, hash, clearAnswer)
 * @returns {{ enter: () => Promise<void>, render: (me: object) => void }}
 */
export function createAccountPage(root, { authApi, me: firstMe, passkeys, providers, deps = {} }) {
  let me = firstMe;
  let offered = passkeys;
  let ssoProviders = providers;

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
    const linked = linkedBlock({ authApi, providers: ssoProviders, ...deps });
    root.replaceChildren(el('div', { className: 'page account-page' }, [
      el('p', { className: 'account-page-message auth-message error', attrs: { 'aria-live': 'polite' } }),
      el('div', { className: 'account-grid' }, [
        profileBlock({ me, authApi, onChanged: refresh }),
        passwordBlock({ me, authApi }),
        mfaBlock({ me, authApi, onChanged: refresh, ...deps }),
        keys?.node ?? null,
        linked?.node ?? null,
        sessions.node,
        orgsBlock(me),
      ]),
    ]));
    sessions.load();
    keys?.load();
    linked?.load();
  }

  return Object.freeze({
    render,
    /** Called each time the page is shown: reads the latest profile and sessions. */
    async enter() {
      if (offered === undefined) offered = await passkeysOffered(authApi);
      if (ssoProviders === undefined) ssoProviders = await providersOf(authApi);
      await refresh();
    },
  });
}
