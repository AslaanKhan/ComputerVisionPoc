// "Find my recorder": works out which kind of recorder is at an address and logs in to it.
// Safety first: several wrong passwords lock the recorder's user for ~30 minutes, so the
// open ports are checked without logging in, then at most one login method is tried and
// no login is ever repeated after the recorder rejects it.
import { IsapiError } from '../isapi/client.js';
import { isSoft } from '../drivers/shared.js';
import { DEVICE_KIND } from '../drivers/device-kind.js';
import { chooseMethod, fingerprintWeb, probePort, probeRecorderPorts } from './probe.js';

/** Upper bound for counting cameras during a test; slower recorders just get cameraCount null. */
export const CAMERA_COUNT_TIMEOUT_MS = 6_000;

/** Soft web errors that mean "no supported web API here", as opposed to "not allowed". */
const API_MISSING_CODES = new Set(['NOT_FOUND', 'BAD_RESPONSE', 'HTTP_ERROR']);

/**
 * @param {string} host @returns {IsapiError}
 */
export const unreachableError = (host) => new IsapiError('UNREACHABLE',
  `Couldn't reach a recorder or camera at ${host}. Check the address and that this computer is on the same network.`);

const notConnectedYetError = () => new IsapiError('UNREACHABLE',
  "This recorder hasn't connected to this app yet. Once it is set up to connect here it does so on its own — try again in a minute.");

const unsupportedError = (host) => new IsapiError('NOT_FOUND',
  `Something answered at ${host}, but it doesn't look like a recorder or camera this app supports. Check the address, or pick the brand under Advanced.`);

/**
 * Tries web drivers in order on one client. Stops at the first hard error (e.g. a rejected
 * password), so a wrong login is never repeated against a second API.
 * @param {object} client
 * @param {ReadonlyArray<{ id: string, testConnection: (client: object) => Promise<object> }>} drivers
 * @param {string} [host]  for the error message
 * @returns {Promise<{ driver: object, info: object }>}
 * @throws {IsapiError} the hard error; FORBIDDEN when the recorder refused this user; otherwise
 *   NOT_FOUND with `apiMissing` true (no API matched and nothing refused the user, so another
 *   login method may be tried).
 */
export async function detectWeb(client, drivers, host = 'this address') {
  let refused = null;
  for (const driver of drivers) {
    try {
      return { driver, info: await driver.testConnection(client) };
    } catch (err) {
      if (!isSoft(err)) throw err;
      if (!API_MISSING_CODES.has(err.code)) refused = err;
    }
  }
  if (refused) throw refused;
  throw Object.assign(unsupportedError(host), { apiMissing: true });
}

/**
 * Driver order with the guessed brand first.
 * @template {{ id: string }} D
 * @param {readonly D[]} drivers @param {string|null} hint @returns {D[]}
 */
export const orderByHint = (drivers, hint) => [
  ...drivers.filter((d) => d.id === hint), ...drivers.filter((d) => d.id !== hint),
];

/** Number of cameras, or null when it can't be read quickly. Never rejects. */
async function countCameras(list, timeoutMs) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
  try {
    const cameras = await Promise.race([list().catch(() => null), timeout]);
    return Array.isArray(cameras) ? cameras.length : null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The test result: the driver's device info plus vendor, deviceKind ('recorder' or 'camera',
 * recorder when unclear), deviceName, model, cameraCount and a plain `kindLabel`
 * ("recorder" / "camera") for messages.
 * @param {object} info @param {string} vendor @param {number|null} cameraCount
 * @returns {object}
 */
export const describeRecorder = (info, vendor, cameraCount) => {
  const deviceKind = info?.deviceKind === DEVICE_KIND.CAMERA ? DEVICE_KIND.CAMERA : DEVICE_KIND.RECORDER;
  return Object.freeze({
    ...info,
    vendor,
    deviceKind,
    kindLabel: deviceKind === DEVICE_KIND.CAMERA ? 'camera' : 'recorder',
    deviceName: info?.deviceName || null,
    model: info?.model || null,
    cameraCount,
  });
};

/**
 * Logs in with one driver on an already-connected client/session and describes the recorder.
 * @param {{ id: string, testConnection: Function, listCameras: Function }} driver
 * @param {object} client @param {{ countTimeoutMs?: number }} [opts]
 */
export async function testWith(driver, client, { countTimeoutMs = CAMERA_COUNT_TIMEOUT_MS } = {}) {
  const info = await driver.testConnection(client);
  const cameraCount = await countCameras(() => driver.listCameras(client), countTimeoutMs);
  return describeRecorder(info, driver.id, cameraCount);
}

/**
 * Builds the vendor "auto" connection test.
 * @param {{ webDrivers: ReadonlyArray<object>, cpplusDriver: object,
 *   clientFor: (nvr: object) => object,
 *   cpplus: { registeredSession: (id: string) => object|null, openOnce: (nvr: object) => Promise<object> },
 *   isup?: { isConnected: (id: string) => Promise<boolean>, driver: object, clientFor: (nvr: object) => object }|null,
 *   probe?: typeof probePort, fingerprint?: typeof fingerprintWeb, countTimeoutMs?: number }} deps
 * @returns {(nvr: object) => Promise<object>}
 */
export function createAutoTester({
  webDrivers, cpplusDriver, clientFor, cpplus, isup = null,
  probe = probePort, fingerprint = fingerprintWeb, countTimeoutMs = CAMERA_COUNT_TIMEOUT_MS,
}) {
  const opts = { countTimeoutMs };

  async function testWeb(nvr) {
    const hint = await fingerprint(nvr).catch(() => null);
    const client = clientFor(nvr);
    const { driver, info } = await detectWeb(client, orderByHint(webDrivers, hint), nvr.host);
    // The login already succeeded inside detectWeb; count cameras on the same client.
    const cameraCount = await countCameras(() => driver.listCameras(client), countTimeoutMs);
    return describeRecorder({ ...info, httpPort: nvr.httpPort }, driver.id, cameraCount);
  }

  async function testSdk(nvr) {
    const session = await cpplus.openOnce(nvr); // the one and only login attempt
    try { return await testWith(cpplusDriver, session, opts); }
    finally { session.close(); }
  }

  return async function testAuto(nvr) {
    const registered = nvr.registrationId ? cpplus.registeredSession(nvr.registrationId) : null;
    if (registered) return testWith(cpplusDriver, registered, opts);
    // A Hikvision recorder at another site connects over ISUP (platform access) instead.
    // Only without an address: a recorder with one is always dialed directly afterwards.
    if (nvr.registrationId && !nvr.host && isup && await isup.isConnected(nvr.registrationId)) {
      return testWith(isup.driver, isup.clientFor(nvr), opts);
    }
    if (!nvr.host) throw notConnectedYetError();

    const ports = await probeRecorderPorts(nvr, { probe });
    const method = chooseMethod(ports);
    if (method === 'none') throw unreachableError(nvr.host);
    if (method === 'sdk') return testSdk(nvr);
    try {
      return await testWeb({ ...nvr, httpPort: ports.webPort });
    } catch (err) {
      // Only when the web port has no recorder API and nothing refused the user is the
      // private protocol tried; a rejected password or an unanswered request ends the test.
      if (ports.sdk && err?.apiMissing === true) return testSdk(nvr);
      throw err;
    }
  };
}
