/**
 * The page's entry point. It asks the server who is here (GET /api/me), then either starts the
 * app or shows the sign-in pages first (spec §13).
 *
 * With sign-in off (NVR_APP_AUTH=off) the server never answers 401, so the app starts straight
 * away, exactly as before: no sign-in screen, no redirect, no account entry.
 */
import { authApi } from './auth-api.js';
import { planStart } from './auth-routes.js';
import { readSession, setSession } from './session.js';

/**
 * Reads what this person may use (caps.js) before the app draws, so nothing they can't use shows
 * even for a moment. Sign-in off: nothing is read; everything shows, as before.
 */
async function startCaps(session) {
  const [{ caps }, { setStorageScope }] = await Promise.all([import('../caps.js'), import('../storage-scope.js')]);
  // /api/me says capabilities: null when the person is in no organisation (only shares): no document.
  const noOrg = Boolean(session.me) && session.me.capabilities === null;
  // Later, the org is closed to them while the page is open: a fresh load opens another of theirs, or says why.
  await caps.start(session.me?.capabilities, { noOrg, onGone: () => location.reload() });
  setStorageScope(caps.current()?.org?.id); // the wall this browser remembers is kept per organisation
  caps.observe(document.body);
  return caps;
}

/** The support banner, while platform staff are in this org (spec §13). */
async function startBanner(caps) {
  const [{ startSupportBanner }, { request, onSupportReadOnly }, { promptDialog }] = await Promise.all([
    import('../org/support-banner.js'), import('../api.js'), import('../ui-kit.js'),
  ]);
  startSupportBanner({ caps, request, onSupportReadOnly, ask: promptDialog, onLeft: () => enterApp('#/home') });
}

/** Starts the app (and, for a signed-in person, the account entry and page). */
async function startApp(session) {
  const caps = session.mode === 'signed-in' ? await startCaps(session) : null;
  await import('../app.js');
  if (!caps) return;
  const { startAccount } = await import('../account/account-start.js');
  startAccount({ authApi, session });
  const [{ startOrg }, { request }] = await Promise.all([import('../org/org-start.js'), import('../api.js')]);
  startOrg({ caps, request, session });
  await startBanner(caps);
}

/** Comes back to the app after signing in: a fresh load, so every part starts signed in. */
function enterApp(returnHash) {
  history.replaceState(history.state, '', returnHash || '#/home');
  location.reload();
}

async function showAuthPages(session) {
  const { startAuthPages } = await import('./auth-pages.js');
  startAuthPages({ authApi, session, onSignedIn: enterApp, onStartApp: () => startApp(session) });
}

async function boot() {
  // A share link's guest (spec §9.8): only what the link allows, never the app or the sign-in pages.
  if (/^#\/guest(?:[/?]|$)/i.test(location.hash)) {
    const { startGuest } = await import('../guest/guest-view.js');
    if ((await startGuest()).shown) return;
    history.replaceState(history.state, '', '#/home'); // sign-in is off here: no guests, the app as before
  }
  const session = await readSession(authApi);
  setSession(session);
  const plan = planStart(session, location.hash);
  if (plan.kind === 'auth') { await showAuthPages(session); return; }
  if (plan.hash) history.replaceState(history.state, '', plan.hash);
  await startApp(session);
}

boot();
