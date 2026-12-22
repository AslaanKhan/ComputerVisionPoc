// The lab server shows the app's pages from this checkout but takes /api/status from the app it
// passes on to (LAB_UPSTREAM), which keeps the AI lab off (NVR_APP_LAB unset). Pages opened here
// are the lab's, so their copy of /api/status says the lab is on.

/** The app's status address, under the path its pages are served at here. */
export const STATUS_PATH = '/nvr/api/status';

/**
 * The app's /api/status answer with the lab switched on; anything that is not its
 * { success, data } envelope is passed on as it came.
 * @param {string} text  the answer's body
 * @returns {string}
 */
export function withLabOn(text) {
  let body;
  try { body = JSON.parse(text); } catch { return text; }
  if (!body || body.success !== true || !body.data || typeof body.data !== 'object' || Array.isArray(body.data)) return text;
  return JSON.stringify({ ...body, data: { ...body.data, lab: { enabled: true } } });
}
