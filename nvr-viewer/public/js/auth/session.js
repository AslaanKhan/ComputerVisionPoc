/**
 * Who is using this page, as the server said when it loaded (GET /api/me):
 * - 'off': sign-in is not on here (NVR_APP_AUTH=off). The app behaves exactly as before it existed;
 * - 'signed-out': the server wants a sign-in (401 UNAUTHENTICATED);
 * - 'signed-in': a person, with their profile and orgs.
 * Anything the page can't read (an old server without /api/me, no answer at all) counts as 'off',
 * so a fault here never locks anyone out of a server that has sign-in off; a server with sign-in
 * on still refuses every request without a session.
 * @typedef {import('./auth-routes.js').Session} Session
 */

/** @type {Readonly<Session>} */
let current = Object.freeze({ mode: 'off' });

/**
 * @param {{ me: () => Promise<any> }} authApi
 * @returns {Promise<Readonly<Session>>}
 */
export async function readSession(authApi) {
  try {
    const me = await authApi.me();
    return Object.freeze(me?.user?.id ? { mode: 'signed-in', me } : { mode: 'off' });
  } catch (err) {
    if (err?.status === 401 && err.code === 'UNAUTHENTICATED') return Object.freeze({ mode: 'signed-out' });
    return Object.freeze({ mode: 'off' });
  }
}

/** @param {Readonly<Session>} session */
export function setSession(session) {
  current = Object.freeze({ ...session });
}

/** @returns {Readonly<Session>} */
export const getSession = () => current;

export const isSignedIn = () => current.mode === 'signed-in';

/** The signed-in person's /api/me document, or null. */
export const currentMe = () => (current.mode === 'signed-in' ? current.me : null);
