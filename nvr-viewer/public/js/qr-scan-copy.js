/**
 * Words for "Scan QR code" in the Add-recorder dialog. Pure, so tested on its own.
 * Everything here is shown with textContent: QR text never becomes HTML.
 * @typedef {import('./qr-parse.js').QrResult} QrResult
 */

const BRAND_NAMES = Object.freeze({ hikvision: 'Hikvision', cpplus: 'CP Plus / Dahua' });

const HOW_IT_CONNECTS = Object.freeze({
  hikvision: 'This recorder connects to this app over ISUP: make up an ISUP key below, then set the same Device ID and key on the recorder (steps below).',
  cpplus: "This recorder connects to this app with Auto Connect: type the recorder's user name and password below, then set the same Device ID on the recorder (steps below).",
});
const TURNED_OFF = Object.freeze({
  hikvision: 'This app does not take Hikvision (ISUP) connections yet: they are turned off in this app. Ask your installer to turn them on before the recorder can connect.',
  cpplus: 'This app does not take Auto Connect connections yet: they are turned off in this app. Ask your installer to turn them on before the recorder can connect.',
});
const CHECK_NOTE = 'Check the details before you continue: nothing is saved until you press Save.';
const ID_NOTE = 'The serial number is filled in as the Recorder ID. You can change it; the recorder must use the same ID.';
const INFERRED_NOTE = "This kind of code is not tested with every model yet: compare the serial number with the recorder's label.";
const CUT_NOTE = 'The code held a very long text; only its beginning was read.';

/**
 * What to show after a scan.
 * @param {QrResult} parsed
 * @param {{ isupOn?: boolean, autoConnectOn?: boolean }} [access]  whether this app takes ISUP / Auto Connect
 *   connections (undefined: not known, the usual note is shown)
 * @returns {{ kind: 'found'|'pick'|'none', title: string, rows: [string, string][], notes: string[],
 *   candidates: string[], raw: string }}
 */
export function scanSummary(parsed, access = {}) {
  const cut = parsed.cut ? [CUT_NOTE] : [];
  const base = { rows: [], candidates: [], raw: parsed.text };
  if (parsed.serial) {
    const rows = [
      ['Brand', BRAND_NAMES[parsed.brand] ?? ''],
      ['Serial number', parsed.serial],
      ['Model', parsed.model],
      parsed.brand === 'hikvision' ? ['Verification code', parsed.code ? `${parsed.code} (not needed here; keep it private)` : ''] : ['', ''],
    ].filter(([label, value]) => label && value);
    const on = parsed.brand === 'hikvision' ? access.isupOn : access.autoConnectOn;
    const how = on === false ? TURNED_OFF[parsed.brand] : HOW_IT_CONNECTS[parsed.brand];
    const notes = [ID_NOTE, how ?? '', parsed.confidence === 'inferred' ? INFERRED_NOTE : '', ...cut, CHECK_NOTE];
    return { ...base, kind: 'found', title: 'Read from the QR code', rows, notes: notes.filter(Boolean) };
  }
  if (parsed.candidates.length) {
    return {
      ...base, kind: 'pick', title: "Which part is the recorder's serial number?", candidates: parsed.candidates,
      notes: ['This code is not one we know. Pick the serial number from it, or type the Recorder ID yourself.', ...cut],
    };
  }
  const isLink = parsed.format === 'app-link';
  return {
    ...base, kind: 'none',
    title: isLink ? 'This QR code is a web link' : 'No recorder details in this code',
    notes: [parsed.note || 'Type the Recorder ID yourself, or scan the code on the recorder\'s label.', ...cut],
  };
}

const CAMERA_ERRORS = Object.freeze({
  insecure: 'The camera only works when this page is opened with https:// (or on this computer). Upload a photo of the code instead.',
  unsupported: 'This browser cannot use the camera here. Upload a photo of the code instead.',
  NotAllowedError: 'Camera access is blocked. Allow the camera for this page in the browser, or upload a photo of the code instead.',
  SecurityError: 'Camera access is blocked. Allow the camera for this page in the browser, or upload a photo of the code instead.',
  NotFoundError: 'No camera was found. Upload a photo of the code instead.',
  OverconstrainedError: 'No camera was found. Upload a photo of the code instead.',
  NotReadableError: 'The camera is busy in another app. Close that app and try again, or upload a photo of the code instead.',
});

/** @param {{ name?: string }} err @returns {string} */
export function cameraErrorText(err) {
  return CAMERA_ERRORS[err?.name] ?? 'The camera could not start. Upload a photo of the code instead.';
}

/**
 * Whether this app takes ISUP / Auto Connect connections, from readRemoteAccess() (add-api.js).
 * @param {{ isup?: { enabled: boolean, port: number|null }|null, autoConnect?: { enabled: boolean, port: number|null }|null }|null} access
 * @returns {{ isupOn: boolean|undefined, autoConnectOn: boolean|undefined }}  undefined: not known
 */
export function accessFlags(access) {
  const on = (listener) => (listener ? Boolean(listener.enabled && listener.port) : undefined);
  return { isupOn: on(access?.isup), autoConnectOn: on(access?.autoConnect) };
}
