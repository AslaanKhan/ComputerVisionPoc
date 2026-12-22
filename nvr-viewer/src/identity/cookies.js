// Session and sign-in cookies (user-management spec §10.3, §10.6).
//
// Names: `__Host-nvr_sid` (the session) and `__Host-nvr_mfa` (a half-finished sign-in). The `__Host-`
// prefix makes the browser refuse the cookie unless it is Secure, has Path=/ and no Domain, and was set
// over HTTPS. It does not need a domain name: a page served over HTTPS on a bare IP (the VM today,
// https://<ip>/nvr/ behind Caddy's `tls internal`) may set it, because the prefix rules look at the
// scheme and the attributes, never at the host's form. The app under `/nvr` still receives it (Path=/).
// Checked 2026-12-22 in Chromium 159 against a self-signed certificate on https://<LAN IP>:8443: the cookie
// was stored (secure, path /, host-only) and sent back to /nvr/… (Firefox and Safari not checked).
//
// Fallback, behind config (NVR_APP_COOKIE_PREFIX=none): the plain names `nvr_sid` / `nvr_mfa`, still
// Secure, HttpOnly and host-only. Use it only if a browser in the field refuses the prefixed cookie.
// A plain-HTTP public URL (a developer's http://127.0.0.1 or http://localhost) also gets the plain
// names, without Secure: a browser would drop a Secure cookie set over HTTP from such an address.

/** A cookie token: 32 random bytes as base64url. */
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
/** The half-finished sign-in lives 5 minutes (§10.3). */
export const MFA_COOKIE_SECONDS = 300;

/**
 * @typedef {Readonly<{ secure: boolean, names: Readonly<{ session: string, mfa: string }> }>} CookieSettings
 */

/**
 * Cookie settings from the environment.
 * @param {Record<string, string|undefined>} env  NVR_APP_PUBLIC_URL, NVR_APP_COOKIE_PREFIX ('host' | 'none')
 * @returns {CookieSettings}
 * @throws {Error} on an unknown prefix, or a plain-HTTP public URL that is not this computer
 */
export function readCookieSettings(env) {
  const prefix = (env.NVR_APP_COOKIE_PREFIX ?? 'host').trim() || 'host';
  if (prefix !== 'host' && prefix !== 'none') throw new Error('NVR_APP_COOKIE_PREFIX must be "host" or "none".');
  const publicUrl = parseUrl(env.NVR_APP_PUBLIC_URL);
  if (publicUrl?.protocol === 'http:') {
    if (!LOOPBACK_HOSTS.has(publicUrl.hostname)) {
      throw new Error('NVR_APP_PUBLIC_URL must be https:// unless the app is opened on this computer (localhost).');
    }
    return cookieSettings({ secure: false, hostPrefix: false });
  }
  return cookieSettings({ secure: true, hostPrefix: prefix === 'host' });
}

/** @param {string|undefined} raw @returns {URL|null} */
function parseUrl(raw) {
  if (!raw) return null;
  try { return new URL(raw); } catch { throw new Error('NVR_APP_PUBLIC_URL is not a valid URL.'); }
}

/**
 * @param {{ secure?: boolean, hostPrefix?: boolean }} [opts]  hostPrefix needs secure
 * @returns {CookieSettings}
 */
export function cookieSettings({ secure = true, hostPrefix = true } = {}) {
  const prefix = hostPrefix && secure ? '__Host-' : '';
  return Object.freeze({ secure, names: Object.freeze({ session: `${prefix}nvr_sid`, mfa: `${prefix}nvr_mfa` }) });
}

/**
 * The cookies of a request, by name (the first of a repeated name wins). Values are not decoded: ours
 * are base64url.
 * @param {string|undefined} header
 * @returns {ReadonlyMap<string, string>}
 */
export function parseCookies(header) {
  const out = new Map();
  for (const part of String(header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (name && !out.has(name)) out.set(name, part.slice(eq + 1).trim());
  }
  return out;
}

/**
 * A well-formed token from the named cookie, or null (a malformed one is never looked up).
 * @param {import('node:http').IncomingMessage|{ headers?: Record<string, unknown> }} req
 * @param {string} name
 * @returns {string|null}
 */
export function readToken(req, name) {
  const value = parseCookies(/** @type {string|undefined} */ (req?.headers?.cookie)).get(name);
  return value && TOKEN_RE.test(value) ? value : null;
}

/** @param {string} token */
export const isWellFormedToken = (token) => typeof token === 'string' && TOKEN_RE.test(token);

/**
 * @param {string} name @param {string} value
 * @param {{ secure: boolean, sameSite: 'Lax'|'Strict', maxAge: number }} opts maxAge in seconds (0 clears)
 * @returns {string} a Set-Cookie value
 */
function serialize(name, value, { secure, sameSite, maxAge }) {
  const parts = [`${name}=${value}`, 'Path=/', `Max-Age=${Math.max(0, Math.floor(maxAge))}`, 'HttpOnly', `SameSite=${sameSite}`];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/**
 * The cookie helpers for one set of settings.
 * @param {CookieSettings} settings
 */
export function createCookieJar(settings) {
  const { secure, names } = settings;
  return Object.freeze({
    names,
    /** @param {string} token @param {number} maxAgeSeconds until the session's absolute expiry */
    session: (token, maxAgeSeconds) => serialize(names.session, token, { secure, sameSite: 'Lax', maxAge: maxAgeSeconds }),
    /** @param {string} token */
    mfa: (token) => serialize(names.mfa, token, { secure, sameSite: 'Strict', maxAge: MFA_COOKIE_SECONDS }),
    clearSession: () => serialize(names.session, '', { secure, sameSite: 'Lax', maxAge: 0 }),
    clearMfa: () => serialize(names.mfa, '', { secure, sameSite: 'Strict', maxAge: 0 }),
    /** @param {import('node:http').IncomingMessage} req */
    sessionToken: (req) => readToken(req, names.session),
    /** @param {import('node:http').IncomingMessage} req */
    mfaToken: (req) => readToken(req, names.mfa),
  });
}

/**
 * Adds Set-Cookie values to a response (before its head is written), keeping any already set.
 * @param {import('node:http').ServerResponse} res
 * @param {...string} cookies
 */
export function setCookies(res, ...cookies) {
  const prev = res.getHeader('Set-Cookie');
  const list = prev === undefined ? [] : Array.isArray(prev) ? prev.map(String) : [String(prev)];
  res.setHeader('Set-Cookie', [...list, ...cookies]);
}
