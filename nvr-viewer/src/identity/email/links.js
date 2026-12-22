// Links in emails (and the ones shown to an admin to hand over by hand): <public url>/#/<page>?token=…
// The token is in the fragment, so it never reaches a server log, a proxy log or a Referer header
// (the UI drops it from the address bar once read: public/js/auth/auth-routes.js).

/** The pages a token link may open (the UI's auth routes, plus the invitation page). */
export const LINK_PAGES = Object.freeze(['reset', 'setup', 'verify-email', 'invite']);
const TOKEN = /^[A-Za-z0-9_-]{16,256}$/;

/**
 * The app's public URL without a trailing slash, checked: http(s), no query or fragment.
 * @param {unknown} raw e.g. NVR_APP_PUBLIC_URL, "https://nvr.example.com/nvr"
 * @returns {string}
 */
export function checkPublicUrl(raw) {
  let url;
  try { url = new URL(String(raw ?? '').trim()); } catch { url = null; }
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.search || url.hash || url.username || url.password) {
    throw new TypeError('NVR_APP_PUBLIC_URL must be an http(s) address without a query or fragment');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * @param {string} publicUrl as checkPublicUrl gives it
 * @param {string} page one of LINK_PAGES
 * @param {string} token base64url
 * @returns {string}
 */
export function tokenLink(publicUrl, page, token) {
  if (!LINK_PAGES.includes(page)) throw new TypeError(`unknown link page "${String(page).slice(0, 20)}"`);
  if (typeof token !== 'string' || !TOKEN.test(token)) throw new TypeError('a link token must be base64url');
  return `${checkPublicUrl(publicUrl)}/#/${page}?token=${token}`;
}

/** A page of the app without a token, e.g. the account page's device list. */
export function pageLink(publicUrl, hashPath) {
  if (!/^[a-z0-9/-]{1,60}$/.test(hashPath)) throw new TypeError('a page path is lower-case letters, digits, - and /');
  return `${checkPublicUrl(publicUrl)}/#/${hashPath}`;
}
