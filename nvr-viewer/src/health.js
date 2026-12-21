import { IsapiError } from './isapi/client.js';

/** NVR error codes that mean "the recorder is not answering at all". */
const OFFLINE_CODES = new Set(['UNREACHABLE', 'TIMEOUT']);

/**
 * @typedef {{ status: 'offline'|'auth'|'error', code: string, message: string }} FailedHealth
 */

/**
 * Turns a failed NVR check into a reachability state the page can show.
 * Anything that is not an NVR error is a bug and is rethrown.
 * @param {unknown} err
 * @returns {FailedHealth}
 */
export function healthFromError(err) {
  if (!(err instanceof IsapiError)) throw err;
  const status = OFFLINE_CODES.has(err.code) ? 'offline' : err.code === 'AUTH_FAILED' ? 'auth' : 'error';
  return { status, code: err.code, message: err.message };
}
