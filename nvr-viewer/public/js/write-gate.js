// Which recorder changes the page may offer. Some CP Plus changes are built but switched off on the
// server until they have been seen from a vendor app (src/drivers/observed-commands.js); the page
// shows those controls disabled, with the same reason, instead of offering a Save that is refused.

/** Same words as the server's NOT_OBSERVED_REASON. */
export const NOT_YET_REASON = 'Not available yet for this recorder: this change has not been confirmed '
  + 'with a CP Plus app, so it is not sent. You can still change it on the recorder or in its own app.';

/** Brands whose camera renames and camera assignments are switched off for now. */
const GATED_VENDORS = new Set(['cpplus']);

/**
 * Why camera renames and camera (IP channel) edits are off for a recorder, or '' when they are on.
 * @param {string|undefined|null} vendor  the saved brand, or the detected one for "auto"
 * @returns {string}
 */
export function cameraWriteReason(vendor) {
  return GATED_VENDORS.has(vendor) ? NOT_YET_REASON : '';
}

/**
 * Which parts of the recorder settings dialog can be changed, from the server's `writeAccess`
 * (missing for older servers: everything on).
 * @param {{ deviceName?: boolean, ntp?: boolean, reason?: string }|undefined|null} access
 * @returns {Readonly<{ name: boolean, ntp: boolean, save: boolean, note: string }>}
 */
export function settingsControls(access) {
  const name = access?.deviceName !== false;
  const ntp = access?.ntp !== false;
  return Object.freeze({ name, ntp, save: name || ntp, note: name && ntp ? '' : (access?.reason || NOT_YET_REASON) });
}

/**
 * The settings patch to send: only the parts that can be changed.
 * @param {{ deviceName: string, ntp: object }} values @param {{ name: boolean, ntp: boolean }} controls
 * @returns {object}
 */
export function settingsPatch(values, controls) {
  return {
    ...(controls.name ? { deviceName: values.deviceName } : {}),
    ...(controls.ntp ? { ntp: values.ntp } : {}),
  };
}
