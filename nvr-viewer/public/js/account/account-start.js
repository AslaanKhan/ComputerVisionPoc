/**
 * For a signed-in person only: the account button at the bottom of the section rail (with "Your
 * account" and "Sign out"), and the account page behind #/account. With sign-in off this file is
 * never loaded, so the app has no trace of it.
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { noticeDialog, toggleMenu } from '../ui-kit.js';
import { parseRoute } from '../router.js';
import { authErrorMessage } from '../auth/auth-copy.js';
import { createAccountPage } from './account-page.js';
import { initialsOf } from './account-model.js';

/** Signs out here, then starts again at the sign-in page. */
async function signOut(authApi) {
  try {
    await authApi.signOut();
  } catch (err) {
    if (err?.code !== 'UNAUTHENTICATED') {
      await noticeDialog({ title: 'Couldn\'t sign out', text: authErrorMessage(err) });
      return;
    }
  }
  history.replaceState(history.state, '', '#/sign-in');
  location.reload();
}

/** The account entry in the rail. @returns {HTMLElement} */
export function accountEntry({ authApi, me, doc = document }) {
  const user = me?.user ?? {};
  const name = user.displayName || user.email || 'Your account';
  const button = el('button', {
    className: 'app-nav-link account-nav-btn',
    attrs: { type: 'button', 'data-nav': 'account', 'aria-haspopup': 'menu', 'aria-expanded': 'false', title: name },
  }, [
    el('span', { className: 'account-avatar', text: initialsOf(user), attrs: { 'aria-hidden': 'true' } }),
    el('span', { text: 'Account' }),
  ]);
  button.addEventListener('click', () => toggleMenu(button, [
    { heading: user.email && user.displayName ? `${user.displayName} · ${user.email}` : name },
    { label: 'Your account', icon: 'user-circle', onSelect: () => { location.hash = '#/account'; } },
    { label: 'Sign out', icon: 'sign-out', onSelect: () => signOut(authApi) },
  ], { label: 'Account' }));
  const item = el('li', { attrs: { id: 'nav-account' } }, [button]);
  doc.getElementById('nav-account')?.remove();
  doc.querySelector('.app-nav-end')?.append(item);
  return item;
}

/**
 * @param {{ authApi: object, session: { me: object } }} deps
 */
export function startAccount({ authApi, session, doc = document }) {
  const entry = accountEntry({ authApi, me: session.me, doc });
  // The shell marks the current section's entry; this one arrived after the first mark.
  if (parseRoute(location.hash).section === 'account') entry.querySelector('[data-nav]')?.setAttribute('aria-current', 'page');
  const root = doc.getElementById('section-account');
  if (!root) return;
  const page = createAccountPage(root, { authApi, me: session.me });
  let shown = false;
  const check = () => {
    const onAccount = parseRoute(location.hash).section === 'account';
    if (onAccount && !shown) page.enter();
    shown = onAccount;
  };
  window.addEventListener('hashchange', check);
  check();
}
