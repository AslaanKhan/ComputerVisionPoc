/**
 * The one check for "an address only this computer can open" (localhost, 127.x.x.x, ::1), used
 * by the page (Add-recorder setup steps, Show QR) and by the server (src/web/phone-links.js,
 * /api/status). Pure, no browser or Node APIs, so both sides import this same file.
 */

const OCTET = '(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const LOOPBACK_RE = new RegExp(`^(localhost|127\\.${OCTET}\\.${OCTET}\\.${OCTET}|::1|\\[::1\\])$`, 'i');
const HOST_RE = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(:\d{1,5})?$/i;

/** @param {unknown} hostname e.g. location.hostname @returns {boolean} */
export const isLoopbackHost = (hostname) => typeof hostname === 'string' && LOOPBACK_RE.test(hostname);

/**
 * The host name of a Host header ("127.0.0.1:8795" -> "127.0.0.1", "[::1]:80" -> "[::1]").
 * @param {unknown} header @returns {string} '' when it is not a host
 */
export function hostOfHeader(header) {
  const match = HOST_RE.exec(String(header ?? ''));
  return match ? match[1] : '';
}
