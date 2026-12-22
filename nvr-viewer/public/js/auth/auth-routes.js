/**
 * The sign-in pages' addresses, and where the app goes once someone is signed in. Pure: nothing
 * here reads or changes the page, so it can be tested on its own.
 *
 * Links the server sends (or an admin copies by hand) look like:
 *   <public url>/#/reset?token=…   <public url>/#/setup?token=…   <public url>/#/verify-email?token=…
 *   <public url>/#/invite?token=… (an invitation to join an organisation)
 * The token is in the fragment, so it never reaches a server log or a Referer header.
 *
 * @typedef {'sign-in'|'forgot'|'reset'|'setup'|'verify-email'|'invite'} AuthPage
 * @typedef {{ page: AuthPage, token: string, returnHash: string, sso?: string, methods?: string[] }} AuthRoute
 * @typedef {{ mode: 'off' } | { mode: 'signed-out' } | { mode: 'signed-in', me: object }} Session
 */

export const AUTH_PAGES = Object.freeze(['sign-in', 'forgot', 'reset', 'setup', 'verify-email', 'invite']);
/** Pages a signed-in person may still open: the link is about something else than signing in. */
const PAGES_WHEN_SIGNED_IN = Object.freeze(['reset', 'verify-email', 'setup', 'invite']);
/** The one auth page sign-in may come back to: an invitation opened before signing in. */
const RETURN_PAGES = Object.freeze(['invite']);
const HOME_HASH = '#/home';
/** What the OIDC callback can say on the sign-in page. */
const SSO_RESULTS = Object.freeze(['mfa', 'mfa_setup', 'not_linked', 'failed', 'rate_limited', 'not_set_up']);
/** The second-step methods `sso=mfa` may carry (`&methods=totp,recovery,passkey`). */
const MFA_METHODS = Object.freeze(['totp', 'recovery', 'passkey']);

/** The known methods in "totp,recovery", in order, without repeats. @param {string|null} raw */
const methodsOf = (raw) => [...new Set(String(raw ?? '').split(',').map((m) => m.trim()))].filter((m) => MFA_METHODS.includes(m));
const MAX_RETURN = 512;
/** Tokens are base64url (the server makes 32 random bytes); a pasted one may lose a few characters. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;

/** @param {string} hash @returns {{ path: string, params: URLSearchParams }} */
function splitHash(hash) {
  const raw = String(hash ?? '').replace(/^#\/?/, '');
  const at = raw.indexOf('?');
  const path = (at < 0 ? raw : raw.slice(0, at)).toLowerCase().replace(/\/+$/, '');
  return { path, params: new URLSearchParams(at < 0 ? '' : raw.slice(at + 1)) };
}

/**
 * A place in the app to come back to after signing in: an in-app hash ("#/…"), never an auth
 * page, never another site. Anything else is Home.
 * @param {unknown} raw @returns {string}
 */
export function safeReturnHash(raw) {
  const hash = String(raw ?? '');
  if (!hash.startsWith('#/') || hash.startsWith('#//') || hash.length > MAX_RETURN) return HOME_HASH;
  if (/[\s\\]/.test(hash)) return HOME_HASH;
  const { path } = splitHash(hash);
  const page = path.split('/')[0];
  if (AUTH_PAGES.includes(page) && !RETURN_PAGES.includes(page)) return HOME_HASH;
  return hash;
}

/**
 * @param {unknown} hash  e.g. "#/reset?token=…"
 * @returns {AuthRoute|null} null for the app's own sections
 */
export function parseAuthRoute(hash) {
  const { path: typed, params } = splitHash(hash);
  const path = typed === 'signin' ? 'sign-in' : typed; // the server's OIDC callback sends #/signin?sso=…
  if (!AUTH_PAGES.includes(path)) return null;
  const token = params.get('token') ?? '';
  const sso = params.get('sso') ?? '';
  return Object.freeze({
    page: /** @type {AuthPage} */ (path),
    token: TOKEN_PATTERN.test(token) ? token : '',
    returnHash: safeReturnHash(params.get('return')),
    ...(SSO_RESULTS.includes(sso) ? { sso } : {}),
    ...(sso === 'mfa' && methodsOf(params.get('methods')).length ? { methods: Object.freeze(methodsOf(params.get('methods'))) } : {}),
  });
}

/** The sign-in page's address, remembering where the person was. @param {string} returnHash */
export function signInHash(returnHash) {
  const back = safeReturnHash(returnHash);
  return back === HOME_HASH ? '#/sign-in' : `#/sign-in?return=${encodeURIComponent(back)}`;
}

/**
 * The token in something pasted: a whole link (".../#/reset?token=…") or the token alone.
 * @param {unknown} text @returns {string} '' when there is none
 */
export function tokenFromPaste(text) {
  const value = String(text ?? '').trim().replace(/[.,;)\]>'"]+$/, '');
  const fromLink = /[?&]token=([^&#\s]+)/.exec(value)?.[1] ?? value;
  let token = fromLink;
  try { token = decodeURIComponent(fromLink); } catch { /* keep it as it was */ }
  return TOKEN_PATTERN.test(token) ? token : '';
}

/**
 * What the page does first, given who the server says is here.
 * - sign-in off: the app, exactly as before sign-in existed;
 * - signed out: the auth page asked for, else sign-in coming back here afterwards;
 * - signed in: the app (at the return address of a sign-in link), unless the link is a reset,
 *   setup, email check or invitation, which still opens.
 * @param {Session} session @param {string} hash
 * @returns {{ kind: 'app', hash?: string } | { kind: 'auth', route: AuthRoute }}
 */
export function planStart(session, hash) {
  if (session.mode === 'off') return { kind: 'app' };
  const route = parseAuthRoute(hash);
  if (session.mode === 'signed-out') {
    return { kind: 'auth', route: route ?? Object.freeze({ page: 'sign-in', token: '', returnHash: safeReturnHash(hash) }) };
  }
  if (!route) return { kind: 'app' };
  if (PAGES_WHEN_SIGNED_IN.includes(route.page)) return { kind: 'auth', route };
  return { kind: 'app', hash: route.returnHash };
}
