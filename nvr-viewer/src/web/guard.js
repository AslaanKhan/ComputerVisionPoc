import { isIP } from 'node:net';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { plainAddress } from './client-ip.js';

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

// Proxy trust (spec §2.4, §10.6 "Proxy"; closes security-review MEDIUM-1). With
// NVR_APP_TRUST_PROXY=1 the app is only reached through Caddy, which adds X-Nvr-Proxy-Secret: a
// request without the right secret is refused, so nothing else on the Docker network or the VM
// can reach the app. This computer itself (loopback, the container's healthcheck) may still come
// in without it, untrusted. Off (the default), nothing changes.

/** The header Caddy adds (Node gives header names in lower case). */
export const PROXY_SECRET_HEADER = 'x-nvr-proxy-secret';
const MIN_SECRET_CHARS = 16;
const NO_SECRET = 'NVR_APP_TRUST_PROXY=1 needs the proxy secret (at least 16 characters) in NVR_APP_PROXY_SECRET_FILE or NVR_APP_PROXY_SECRET.';
/** @type {Readonly<Rejection>} */
const PROXY_REQUIRED = Object.freeze({ status: 403, code: 'PROXY_REQUIRED', message: 'Open the app through its web address.' });

const digest = (text) => createHash('sha256').update(text, 'utf8').digest();
const isUsableSecret = (secret) => typeof secret === 'string' && secret.length >= MIN_SECRET_CHARS;
const isLoopback = (address) => /^127\./.test(address) || address === '::1';

/**
 * Proxy settings from the environment. The secret is read only while trust is on: from the file
 * NVR_APP_PROXY_SECRET_FILE (a Docker secret), else NVR_APP_PROXY_SECRET. Errors never hold it.
 * @param {Record<string, string|undefined>} env
 * @param {(file: string, encoding: 'utf8') => string} [readFile]
 * @returns {Readonly<{ trustProxy: boolean, secret: string, strict: boolean }>}
 *   strict (NVR_APP_PROXY_STRICT=1, the desktop app's engine): this computer itself needs the secret too
 */
export function readProxySettings(env, readFile = readFileSync) {
  if (env.NVR_APP_TRUST_PROXY !== '1') return Object.freeze({ trustProxy: false, secret: '', strict: false });
  const secret = readSecret(env, readFile);
  if (!isUsableSecret(secret)) throw new Error(NO_SECRET);
  return Object.freeze({ trustProxy: true, secret, strict: env.NVR_APP_PROXY_STRICT === '1' });
}

/** The secret from its file, else from the environment; '' when neither is set. */
function readSecret(env, readFile) {
  const file = (env.NVR_APP_PROXY_SECRET_FILE ?? '').trim();
  if (!file) return (env.NVR_APP_PROXY_SECRET ?? '').trim();
  try {
    return String(readFile(file, 'utf8')).trim();
  } catch (err) {
    throw new Error(`Cannot read NVR_APP_PROXY_SECRET_FILE (${err?.code ?? 'unknown error'}).`);
  }
}

/**
 * @param {{ trustProxy?: boolean, secret?: string, strict?: boolean }} [settings]  from readProxySettings
 * @returns {Readonly<{ check: (req: import('node:http').IncomingMessage) => Rejection|null,
 *   isTrusted: (req: import('node:http').IncomingMessage) => boolean }>}
 *   check: null when the request may go on; isTrusted: it carried the right secret (its
 *   X-Forwarded-For can be believed, client-ip.js)
 * @throws {Error} when trust is on without a usable secret
 */
export function createProxyGuard({ trustProxy = false, secret = '', strict = false } = {}) {
  if (!trustProxy) return Object.freeze({ check: () => null, isTrusted: () => false });
  if (!isUsableSecret(secret)) throw new Error(NO_SECRET);
  const expected = digest(secret);
  // Both sides hashed first: equal lengths for timingSafeEqual, and no early exit on a length.
  const isTrusted = (req) => {
    const given = req.headers?.[PROXY_SECRET_HEADER];
    return typeof given === 'string' && timingSafeEqual(digest(given), expected);
  };
  const check = (req) => {
    if (isTrusted(req)) return null;
    const fromHere = !strict && req.headers?.[PROXY_SECRET_HEADER] === undefined && isLoopback(plainAddress(req.socket?.remoteAddress));
    return fromHere ? null : PROXY_REQUIRED;
  };
  return Object.freeze({ check, isTrusted });
}
