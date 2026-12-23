/**
 * Shows the sign-in pages before the app starts, and moves between them as the address changes
 * (#/sign-in, #/forgot, #/reset?token=…, #/setup?token=…, #/verify-email?token=…, #/invite?token=…).
 */
import { loadAppInfo } from '../app-info.js';
import { mountAuthView } from './auth-view.js';
import { parseAuthRoute, signInHash } from './auth-routes.js';
import { createSignInFlow } from './sign-in-flow.js';
import { passkeysOffered } from './webauthn-client.js';
import { secondStepKind, showPassword, showSecondFactor } from './sign-in-page.js';
import { ssoMessage } from './auth-copy.js';
import { showForgot, showReset, showVerifyEmail } from './recovery-pages.js';
import { showMfaSetup, showSetup } from './setup-page.js';
import { showInvite } from './invite-page.js';

/** The Google / Microsoft sign-ins the server offers; none when it can't say. */
async function ssoProviders(authApi) {
  try {
    const answer = await authApi.oidc?.();
    return Array.isArray(answer?.providers) ? answer.providers.map(String) : [];
  } catch {
    return [];
  }
}

const COOKIE_TROUBLE = 'You signed in, but this browser didn\'t keep the sign-in. Allow cookies for this site, and open it with https://, then try again.';

/**
 * @param {{ authApi: ReturnType<typeof import('./auth-api.js').createAuthApi>,
 *   session: import('./auth-routes.js').Session, onSignedIn: (returnHash: string) => void,
 *   onStartApp: () => void, doc?: Document, passkeys?: boolean }} deps
 *   onSignedIn: signed in now (the app loads at returnHash); onStartApp: already signed in, start the app here
 * @returns {Promise<{ render: () => void, stop: () => void }>}
 */
export async function startAuthPages({ authApi, session, onSignedIn, onStartApp, doc = document, passkeys }) {
  const view = mountAuthView(doc);
  // In the desktop app: help where a person without a connection is stuck. In a browser the server refuses
  // this to someone signed out, which is an answer here (authApi), not a reason to go to sign-in.
  loadAppInfo(() => authApi.status()).then(async ({ desktop }) => { if (desktop) view.addBelow((await import('../desktop/help-block.js')).helpLink()); }).catch(() => undefined);
  const offered = passkeys ?? await passkeysOffered(authApi);
  const providers = await ssoProviders(authApi);
  const go = (hash) => { location.hash = hash; };
  const signedIn = session.mode === 'signed-in';
  let returnHash = '#/home';

  /** Checks the server sees the new session before leaving, so a refused cookie can't loop. */
  async function done() {
    try {
      await authApi.me();
    } catch {
      showPassword(signInDeps, { error: COOKIE_TROUBLE });
      return;
    }
    onSignedIn(returnHash);
  }
  const pageDeps = { view, authApi, go };
  const setupDeps = { ...pageDeps, onDone: () => done() };
  const signInDeps = {
    view, go, passkeys: offered, providers, flow: createSignInFlow({ authApi }),
    onDone: () => done(), onMfaSetup: () => showMfaSetup(setupDeps),
  };

  function render() {
    const route = parseAuthRoute(location.hash);
    if (!route) { go(signInHash(location.hash)); return; } // someone typed an app address: sign in first
    // Tokens are read once, then dropped from the address bar and the history.
    if (route.token) history.replaceState(history.state, '', `#/${route.page}`);
    returnHash = route.returnHash;
    if (route.page === 'forgot') showForgot(pageDeps);
    else if (route.page === 'reset') showReset(pageDeps, route.token);
    else if (route.page === 'setup') showSetup(setupDeps, route.token);
    else if (route.page === 'invite') showInvite({ ...setupDeps, signedIn, me: session.me ?? null }, route.token);
    else if (route.page === 'verify-email') {
      showVerifyEmail({ ...pageDeps, signedIn, onContinue: () => { stop(); view.remove(); onStartApp(); } }, route.token);
    } else if (signedIn) { stop(); view.remove(); onStartApp(); }
    else signInStep(route.sso, route.methods);
  }

  /** The sign-in page, or where the Google / Microsoft sign-in left off (`#/signin?sso=…[&methods=totp,…]`). */
  function signInStep(sso, methods) {
    if (sso) history.replaceState(history.state, '', '#/sign-in'); // said once, not again on reload
    if (sso === 'mfa') showSecondFactor(signInDeps, { methods }, secondStepKind(methods));
    else if (sso === 'mfa_setup') showMfaSetup(setupDeps);
    else showPassword(signInDeps, { error: ssoMessage(sso) });
  }
  // replaceState (dropping a token) fires no hashchange, so this only follows the person's moves.
  const onHash = () => render();
  function stop() { window.removeEventListener('hashchange', onHash); }

  window.addEventListener('hashchange', onHash);
  render();
  return { render, stop };
}
