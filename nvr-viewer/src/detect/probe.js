// No-login checks used before "Find my recorder" logs in: which ports answer at all
// (plain TCP connect) and, for the web port, which brand the login challenge looks like.
// Nothing here ever sends credentials, so none of it can lock the recorder's user.
import net from 'node:net';
import { httpRequest } from '../http/request.js';
import { formatHost } from '../http/host.js';
import { headerValues, parseChallenge } from '../isapi/digest.js';

export const PROBE_TIMEOUT_MS = 2_500;
export const DEFAULT_SDK_PORT = 25_001;
const HTTP_DEFAULT_PORT = 80;
const HTTPS_DEFAULT_PORT = 443;
const FINGERPRINT_PATH = '/ISAPI/System/deviceInfo';

/** @typedef {'web'|'sdk'|'none'} DetectMethod */
/** @typedef {{ webPort: number, sdkPort: number, web: boolean, sdk: boolean }} PortProbe */

/**
 * Resolves true when a TCP connection to host:port opens within the timeout. Never rejects.
 * @param {string} host @param {number} port @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
export function probePort(host, port, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (open) => { socket.destroy(); resolve(open); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * The web port the test will use: httpPort, or 443 when HTTPS is ticked but the port was left at 80.
 * @param {{ httpPort?: number, useHttps?: boolean }} nvr @returns {number}
 */
export function webPortOf(nvr) {
  const port = Number(nvr.httpPort) || HTTP_DEFAULT_PORT;
  return nvr.useHttps && port === HTTP_DEFAULT_PORT ? HTTPS_DEFAULT_PORT : port;
}

/** @param {{ sdkPort?: number }} nvr @returns {number} */
export const sdkPortOf = (nvr) => Number(nvr.sdkPort) || DEFAULT_SDK_PORT;

/**
 * Checks the web and private-protocol ports in parallel.
 * @param {{ host: string, httpPort?: number, useHttps?: boolean, sdkPort?: number }} nvr
 * @param {{ probe?: typeof probePort, timeoutMs?: number }} [opts]
 * @returns {Promise<PortProbe>}
 */
export async function probeRecorderPorts(nvr, { probe = probePort, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const webPort = webPortOf(nvr);
  const sdkPort = sdkPortOf(nvr);
  const [web, sdk] = await Promise.all([probe(nvr.host, webPort, timeoutMs), probe(nvr.host, sdkPort, timeoutMs)]);
  return Object.freeze({ webPort, sdkPort, web: web === true, sdk: sdk === true });
}

/**
 * Picks the single most likely way to log in, from which ports are open.
 * @param {{ web: boolean, sdk: boolean }} ports @returns {DetectMethod}
 */
export function chooseMethod({ web, sdk }) {
  if (web) return 'web';
  if (sdk) return 'sdk';
  return 'none';
}

/**
 * Guesses the brand from an unauthenticated answer to an ISAPI path. Only used to choose
 * which API to try first; a wrong guess costs nothing because both APIs stay available.
 * @param {{ status: number, headers?: Record<string, string|string[]>, rawHeaders?: string[] }} res
 * @returns {'hikvision'|'dahua'|null}
 */
export function brandFromResponse(res) {
  const server = String(res.headers?.server ?? '');
  const realms = headerValues(res.rawHeaders ?? [], 'www-authenticate')
    .map(parseChallenge).filter(Boolean).map((c) => String(c.realm ?? ''));
  if (/dahua/i.test(server) || realms.some((r) => /^Login to /i.test(r) || /dahua/i.test(r))) return 'dahua';
  if (/App-webs|DNVRS-Webs|hikvision/i.test(server)
    || realms.some((r) => /^(DS-|IP Camera|Hikvision|HIK)/i.test(r))) return 'hikvision';
  // An ISAPI path that is simply missing (without asking for a login) is not a Hikvision recorder.
  if (res.status === 404) return 'dahua';
  return null;
}

/**
 * One request WITHOUT credentials to the web port, to guess the brand. Never rejects.
 * @param {{ host: string, httpPort: number, useHttps?: boolean }} nvr
 * @param {{ request?: typeof httpRequest, timeoutMs?: number }} [opts]
 * @returns {Promise<'hikvision'|'dahua'|null>}
 */
export async function fingerprintWeb(nvr, { request = httpRequest, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const url = `${nvr.useHttps ? 'https' : 'http'}://${formatHost(nvr.host)}:${nvr.httpPort}${FINGERPRINT_PATH}`;
  try {
    return brandFromResponse(await request({ method: 'GET', url, timeoutMs }));
  } catch {
    return null;
  }
}
