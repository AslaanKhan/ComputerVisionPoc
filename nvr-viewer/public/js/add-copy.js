// Plain-language wording for the Add-recorder flow. Pure functions, no DOM.

const BRAND_NAMES = Object.freeze({
  hikvision: 'Hikvision',
  dahua: 'CP Plus / Dahua',
  cpplus: 'CP Plus',
});

// Factory-default device names say nothing about which recorder this is.
const GENERIC_NAME_RE = /^(network video recorder|embedded net dvr|nvr|dvr|xvr|hvr|recorder)$/i;

const LOCK_WARNING ="A wrong password several times in a row can lock this recorder's user for about 30 minutes.";

/** Plain message per form field, used for both browser-side and server-side validation. */
export const FIELD_MESSAGES = Object.freeze({
  host: 'Type just the address, for example 192.168.1.238 (no http:// and no slashes).',
  hostMissing: "Type the address of the recorder or camera.",
  hostForbidden: "That address points back at this server, not at a recorder. Type the recorder's own address, for example 192.168.1.238.",
  hostFourNumbers: 'Write the IP address as four numbers, for example 192.168.1.238.',
  registrationId: 'Use letters, numbers, dashes or dots only (no quotes or backslashes).',
  registrationIdMissing: 'Type the Recorder ID set on the recorder.',
  registrationIdIsup: 'For Hikvision, use letters, numbers, dashes or underscores only.',
  registrationIdTaken: 'Another recorder in your list already uses this Recorder ID.',
  username: 'Type the user name you use to log in to the recorder.',
  password: 'Type the password for this user.',
  passwordAgain: 'You changed the address, so type the password again. A saved password is only used at the address it was saved for.',
  isupKey: 'Use 8 to 32 letters, numbers or symbols, with no spaces.',
  isupKeyMissing: 'Type the ISUP key, or press "Make a key" and set the same key on the recorder.',
  name: 'Use up to 60 characters, without quotes.',
  port: 'Use a number from 1 to 65535.',
});

const SERVER_FIELD = Object.freeze({
  host: 'host', registrationId: 'registrationId', username: 'username', password: 'password', isupKey: 'isupKey',
  name: 'name', httpPort: 'port', rtspPort: 'port', sdkPort: 'port',
});

/**
 * Brand name for a detected vendor id, or null when unknown.
 * @param {string|undefined} vendor
 * @returns {string|null}
 */
export function brandName(vendor) {
  return BRAND_NAMES[vendor] ?? null;
}

/**
 * Camera count as words, or '' when unknown.
 * @param {unknown} count
 * @returns {string}
 */
export function cameraCountText(count) {
  if (!Number.isInteger(count) || count < 0) return '';
  return count === 1 ? '1 camera' : `${count} cameras`;
}

/**
 * One-line summary of what "Find it" found, e.g. "Found CP Plus recorder CP-UNR-4K2041-V4".
 * @param {{ vendor?: string, model?: string, deviceName?: string, cameraCount?: number|null, deviceKind?: string }} info
 * @returns {{ title: string, detail: string }}
 */
export function describeFound(info = {}) {
  const brand = brandName(info.vendor);
  const model = typeof info.model === 'string' ? info.model.trim() : '';
  const isCamera = info.deviceKind === 'camera';
  const title = ['Found', brand, isCamera ? 'camera' : 'recorder', model].filter(Boolean).join(' ');
  // "1 camera" says nothing about a single camera; a multi-lens camera still gets its count.
  const detail = isCamera && info.cameraCount === 1 ? '' : cameraCountText(info.cameraCount);
  return { title, detail };
}

/**
 * A sensible default name: the recorder's own name, else its model, else the address.
 * @param {{ deviceName?: string, model?: string }|null} info
 * @param {string} fallback  address or Recorder ID
 * @returns {string}
 */
export function suggestedName(info, fallback) {
  const ownName = GENERIC_NAME_RE.test(String(info?.deviceName ?? '').trim()) ? '' : info?.deviceName;
  const candidates = [ownName, info?.model, fallback];
  const pick = candidates.find((v) => typeof v === 'string' && v.trim() !== '') ?? '';
  return pick.trim().replace(/["\\\x00-\x1f]/g, '').slice(0, 60);
}

/**
 * Explains a failed check or save: what happened plus what to try.
 * @param {{ code?: string, message?: string }} err
 * @param {{ address?: string }} [ctx]
 * @returns {{ title: string, tips: string[], isLoginProblem: boolean }}
 */
export function explainError(err, { address = '' } = {}) {
  const where = address ? ` at ${address}` : '';
  switch (err?.code) {
    case 'UNREACHABLE':
    case 'TIMEOUT':
      return {
        title: `Couldn't reach a recorder or camera${where}.`,
        tips: [
          'Check the address. It is shown in the recorder\'s network settings.',
          'Make sure the recorder is switched on and on the same network as this app.',
          'If its web page uses a different port, set it under Advanced.',
        ],
        isLoginProblem: false,
      };
    case 'AUTH_FAILED':
      return {
        title: 'The recorder did not accept this user name or password.',
        tips: ['Check both carefully before trying again.', LOCK_WARNING],
        isLoginProblem: true,
      };
    case 'FORBIDDEN':
      return {
        title: 'This user is not allowed to watch cameras remotely.',
        tips: ['Use the admin user, or give this user permission for live view on the recorder.'],
        isLoginProblem: false,
      };
    case 'NOT_FOUND':
      return {
        title: `Something answered${where}, but it doesn't look like a recorder or camera this app supports.`,
        tips: [
          'Check the address.',
          'If you know the brand or the ports, set them under Advanced and try again.',
        ],
        isLoginProblem: false,
      };
    case 'OFFLINE':
      return {
        title: "This app's server isn't responding.",
        tips: ['Make sure it is still running, then try again.'],
        isLoginProblem: false,
      };
    case 'UNSUPPORTED':
      return {
        title: "Changing a saved recorder isn't available on this server yet.",
        tips: ['Remove the recorder and add it again with the new details.'],
        isLoginProblem: false,
      };
    default:
      return {
        title: err?.message || 'Something went wrong.',
        tips: ['Check the details and try again.'],
        isLoginProblem: false,
      };
  }
}

/** Server answers that need their own wording rather than the field's usual hint. */
function specialFieldMessage(path, text) {
  if (path === 'registrationId' && text.includes('already used')) return 'registrationIdTaken';
  if (path === 'password' && text.includes('type the password again')) return 'passwordAgain';
  if (path === 'host' && text.includes('four numbers')) return 'hostFourNumbers';
  if (path === 'host' && /can't be|own services/.test(text)) return 'hostForbidden';
  return null;
}

/**
 * A VALIDATION answer's details as "path: message" lines. Two shapes: the standard
 * { issues: [{ path, message }] } (preferred when present), and the older list of "field: message"
 * strings some routes still send.
 * @param {unknown} details @returns {string[]}
 */
export function detailLines(details) {
  const issues = details && !Array.isArray(details) ? details.issues : null;
  if (Array.isArray(issues)) {
    return issues.filter((i) => i && i.message).map((i) => {
      const path = Array.isArray(i.path) ? i.path.join('.') : String(i.path ?? '');
      return path ? `${path}: ${i.message}` : String(i.message);
    });
  }
  return Array.isArray(details) ? details.map(String) : [];
}

/**
 * Turns server validation details into plain per-field messages.
 * @param {{ issues: { path: (string|number)[]|string, message: string }[] } | string[]} details
 * @returns {{ fields: Record<string, string>, other: string[] }}
 */
export function fieldErrorsFromDetails(details = []) {
  return detailLines(details).reduce((acc, line) => {
    const [path, ...rest] = String(line).split(':');
    const key = specialFieldMessage(path?.trim(), rest.join(':')) ?? SERVER_FIELD[path?.trim()];
    if (!key) return { ...acc, other: [...acc.other, String(line)] };
    return { ...acc, fields: { ...acc.fields, [path.trim()]: FIELD_MESSAGES[key] } };
  }, { fields: {}, other: [] });
}

export { LOCK_WARNING };
