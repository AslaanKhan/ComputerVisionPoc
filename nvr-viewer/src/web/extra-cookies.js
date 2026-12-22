// Cookies of identity lane B next to identity lane A's session and sign-in cookies (src/identity/cookies.js):
// the guest cookie (share links) and the OIDC round-trip cookie. Same naming rule (the __Host- prefix
// when the app's settings use it), HttpOnly, Path=/, Secure when the settings are.
import { readToken, parseCookies } from '../identity/cookies.js';

/**
 * @param {import('../identity/cookies.js').CookieSettings} settings
 * @param {string} base e.g. 'nvr_guest' (takes the place of nvr_sid in the session cookie's name)
 * @param {'Lax'|'Strict'} sameSite
 */
export function namedCookie(settings, base, sameSite = 'Lax') {
  const name = settings.names.session.replace('nvr_sid', base);
  const cookie = (value, maxAge) => [`${name}=${value}`, 'Path=/', `Max-Age=${Math.max(0, Math.floor(maxAge))}`,
    'HttpOnly', `SameSite=${sameSite}`, ...(settings.secure ? ['Secure'] : [])].join('; ');
  return Object.freeze({
    name,
    /** @param {string} value base64url @param {number} maxAgeSeconds */
    set: (value, maxAgeSeconds) => cookie(value, maxAgeSeconds),
    clear: () => cookie('', 0),
    /** A well-formed 32-byte token from the cookie, or null. @param {import('node:http').IncomingMessage} req */
    token: (req) => readToken(req, name),
    /** The raw value (base64url only), or null. @param {import('node:http').IncomingMessage} req */
    raw: (req) => {
      const v = parseCookies(/** @type {string|undefined} */ (req?.headers?.cookie)).get(name);
      return v && /^[A-Za-z0-9_-]{1,4096}$/.test(v) ? v : null;
    },
  });
}
