// CP Plus rule: this app only sends a recorder command sequence that has been seen coming from a
// real client (KVMS, the vendor's NetSDK, or the recorder's own web page). Commands that were built
// from the method list but never observed stay switched off here until an observation confirms
// them (see investigation/parity-plan.md, steps 0.6 / 2.x). Reads that already ran on the link are
// not listed: only the moves and writes that were never seen.
import { IsapiError } from '../isapi/client.js';

/**
 * One switch per unobserved CP Plus feature. Flip one to true only after its exact command
 * (method and table shape) was seen from a real client.
 *  - ptz: ptz.getCurrentProtocolCaps / ptz.start / ptz.stop
 *  - deviceName: configManager.setConfig General (MachineName)
 *  - ntp: configManager.setConfig NTP
 *  - channelTitle: configManager.setConfig ChannelTitle (camera rename)
 *  - remoteChannel: the IP camera assignment write (RemoteChannel)
 */
export const CPPLUS_OBSERVED = Object.freeze({
  ptz: false,
  deviceName: false,
  ntp: false,
  channelTitle: false,
  remoteChannel: false,
});

/** Error code for "built, but switched off for this recorder"; the web layer answers 409. */
export const NOT_OBSERVED_CODE = 'NOT_SUPPORTED';

/** What a person is told, in the API answer and next to the disabled control. */
export const NOT_OBSERVED_REASON = 'Not available yet for this recorder: this change has not been confirmed '
  + 'with a CP Plus app, so it is not sent. You can still change it on the recorder or in its own app.';

const CPPLUS_ID = 'cpplus';

/**
 * Whether a feature may be used with a recorder driven by `driverId`. Every brand other than
 * CP Plus is allowed (Hikvision ISAPI is a documented client API).
 * @param {string} driverId @param {keyof typeof CPPLUS_OBSERVED} feature
 * @param {Readonly<Record<string, boolean>>} [observed]
 * @returns {boolean}
 */
export function isAllowed(driverId, feature, observed = CPPLUS_OBSERVED) {
  if (driverId !== CPPLUS_ID) return true;
  if (!Object.hasOwn(observed, feature)) throw new Error(`Unknown CP Plus feature "${feature}".`);
  return observed[feature] === true;
}

/**
 * Throws the "not available yet" error when any of the features is switched off for this driver.
 * @param {string} driverId @param {string[]} features @param {Readonly<Record<string, boolean>>} [observed]
 */
export function assertAllowed(driverId, features, observed = CPPLUS_OBSERVED) {
  if (features.some((f) => !isAllowed(driverId, f, observed))) {
    throw new IsapiError(NOT_OBSERVED_CODE, NOT_OBSERVED_REASON);
  }
}

/**
 * The features a settings patch would write: device name and/or time server.
 * @param {{ deviceName?: string, ntp?: object }} patch @returns {string[]}
 */
export function settingsFeatures(patch) {
  return [
    typeof patch?.deviceName === 'string' ? 'deviceName' : null,
    patch?.ntp && typeof patch.ntp === 'object' ? 'ntp' : null,
  ].filter(Boolean);
}

/**
 * Which settings the page may offer for writing, with the reason when some are off.
 * @param {string} driverId @param {Readonly<Record<string, boolean>>} [observed]
 * @returns {Readonly<{ deviceName: boolean, ntp: boolean, reason: string }>}
 */
export function settingsWriteAccess(driverId, observed = CPPLUS_OBSERVED) {
  const deviceName = isAllowed(driverId, 'deviceName', observed);
  const ntp = isAllowed(driverId, 'ntp', observed);
  return Object.freeze({ deviceName, ntp, reason: deviceName && ntp ? '' : NOT_OBSERVED_REASON });
}
