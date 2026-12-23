/**
 * fetch() with the app's sign-in handling, for every caller that talks to the app's server
 * (api.js, recordings, pictures, previews…), so none of them needs its own copy (spec §9.9):
 * - 401 UNAUTHENTICATED (the session ended): onUnauthenticated() goes to the sign-in page;
 * - 401 STEP_UP_REQUIRED (a sensitive change): onStepUp() asks for the password again; if the
 *   person confirms, the same request is sent once more, and only once;
 * - every answer's X-Nvr-Policy header (the policy version) goes to the policy watchers, so the
 *   capability document is read again when someone's rights change (caps.js).
 * The answer is returned as it is otherwise. With sign-in off neither 401 code is ever sent.
 */
import { parseAuthRoute, signInHash } from './auth-routes.js';

/** @typedef {(url: string, init?: RequestInit) => Promise<Response>} FetchLike */

const policyWatchers = new Set();

/** Calls fn(version) with each X-Nvr-Policy header seen. @returns {() => void} unsubscribe */
export function watchPolicy(fn) {
  policyWatchers.add(fn);
  return () => policyWatchers.delete(fn);
}

function notePolicy(res) {
  const version = res?.headers?.get?.('X-Nvr-Policy');
  if (version) policyWatchers.forEach((fn) => fn(version));
}

/** The envelope's error code of a 401, without using up the body. @param {Response} res */
async function codeOf(res) {
  try {
    return (await res.clone().json())?.code;
  } catch {
    return undefined;
  }
}

/**
 * @param {{ fetchImpl?: FetchLike, onUnauthenticated?: () => void,
 *   onStepUp?: (err: { code: string, status: number }) => Promise<boolean> }} [deps]
 * @returns {FetchLike}
 */
export function createAuthFetch({ fetchImpl = (url, init) => fetch(url, init), onUnauthenticated, onStepUp } = {}) {
  return async function authFetch(url, init = {}) {
    const res = await fetchImpl(url, init);
    notePolicy(res);
    if (res.status !== 401) return res;
    const code = await codeOf(res);
    if (code === 'UNAUTHENTICATED') {
      onUnauthenticated?.();
      return res;
    }
    if (code !== 'STEP_UP_REQUIRED' || !onStepUp) return res;
    if (!(await onStepUp({ code, status: res.status }))) return res;
    const again = await fetchImpl(url, init);
    notePolicy(again);
    return again;
  };
}

let leaving = false;
/**
 * The session ended while the app was open: start again on the sign-in page, coming back here after.
 * Never from a sign-in page itself: it would load again and again, and drop a link's page.
 */
export function goToSignIn() {
  if (leaving || parseAuthRoute(location.hash)) return;
  leaving = true;
  history.replaceState(history.state, '', signInHash(location.hash));
  location.reload();
}

/** Asks for the password (and code) again; the dialog is loaded only the first time it is needed. */
export async function askStepUp(err) {
  const { askStepUp: ask } = await import('./step-up-dialog.js');
  return ask(err);
}

/** The app's fetch: use it (not window.fetch) for every request to the app's own server. */
export const authFetch = createAuthFetch({ onUnauthenticated: goToSignIn, onStepUp: askStepUp });
