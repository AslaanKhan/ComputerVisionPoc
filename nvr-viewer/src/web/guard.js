import { isIP } from 'node:net';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const LOCAL_NAMES = new Set(['localhost']);

/** @typedef {{ status: number, code: string, message: string }} Rejection */

/** @param {string|undefined} hostHeader @returns {URL|null} */
const parseHost = (hostHeader) => {
  try {
    return hostHeader ? new URL(`http://${hostHeader}`) : null;
  } catch {
    return null;
  }
};

/**
 * DNS-rebinding defence: a browser tricked into calling us through an attacker's
 * domain sends that domain as Host. IP literals, localhost and names the user
 * listed in NVR_APP_ALLOWED_HOSTS are accepted.
 * @param {string|undefined} hostHeader
 * @param {readonly string[]} [extraHosts]  lower-case host names
 * @returns {boolean}
 */
export function isAllowedHost(hostHeader, extraHosts = []) {
  const url = parseHost(hostHeader);
  if (!url) return false;
  const name = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return isIP(name) !== 0 || LOCAL_NAMES.has(name) || extraHosts.includes(name);
}

/**
 * True when there is no Origin (not a browser) or it is this server's own origin.
 * @param {string|undefined} originHeader
 * @param {string|undefined} hostHeader
 * @returns {boolean}
 */
export function isSameOrigin(originHeader, hostHeader) {
  if (originHeader === undefined) return true;
  const host = parseHost(hostHeader);
  try {
    return host !== null && new URL(originHeader).host === host.host;
  } catch {
    return false; // "null" or garbage
  }
}

/**
 * Decides whether a request may reach the app.
 * @param {import('node:http').IncomingMessage} req
 * @param {readonly string[]} [extraHosts]
 * @returns {Rejection|null}  null when allowed
 */
export function checkRequest(req, extraHosts = []) {
  const { host, origin } = req.headers;
  if (!isAllowedHost(host, extraHosts)) {
    return { status: 403, code: 'HOST_NOT_ALLOWED', message: 'Open the app by its IP address or localhost, or add this name to NVR_APP_ALLOWED_HOSTS.' };
  }
  if (SAFE_METHODS.has(req.method ?? 'GET')) return null;
  if (!isSameOrigin(origin, host) || req.headers['sec-fetch-site'] === 'cross-site') {
    return { status: 403, code: 'CROSS_ORIGIN', message: 'Requests from other websites are not allowed.' };
  }
  const hasBody = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH';
  if (hasBody && !/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
    return { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Send the request body as application/json.' };
  }
  return null;
}

/**
 * Same checks for WebSocket upgrades, which browsers send cross-site without CORS.
 * @param {import('node:http').IncomingMessage} req
 * @param {readonly string[]} [extraHosts]
 * @returns {boolean}
 */
export function isUpgradeAllowed(req, extraHosts = []) {
  const { host, origin } = req.headers;
  return isAllowedHost(host, extraHosts) && isSameOrigin(origin, host);
}
