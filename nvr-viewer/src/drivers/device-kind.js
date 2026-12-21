// Recorder or single camera? Both answer the same web APIs and private protocol, so the
// kind is read from the device's own type/model text. Anything unclear counts as a recorder,
// so recorders keep working exactly as before.

/** @typedef {'recorder'|'camera'} DeviceKind */

export const DEVICE_KIND = Object.freeze({ RECORDER: 'recorder', CAMERA: 'camera' });

/** Upper bound for a camera's own video inputs (multi-sensor cameras have 2-4, panoramic up to 8). */
export const MAX_OWN_INPUTS = 8;

/** Recorder words: Hikvision deviceType NVR/DVR/HybirdNVR/DVS, Dahua NVR/XVR/HCVR, CP Plus UNR/UVR. */
const RECORDER_RE = /NVR|DVR|XVR|HCVR|HVR|MVR|UNR|UVR|DVS|NVS/i;
/** Recorder model numbers without a recorder word: Hikvision DS-7xxx/8xxx/9xxx, Prama PT-NR. */
const RECORDER_MODEL_RE = /^DS-[789]\d{3}|^PT-NR/i;
/** Hikvision deviceType values for cameras: IPCamera, IPDome, IPZoom, PTZ, thermal... */
const CAMERA_TYPE_RE = /^IPC$|IP\s*Cam|IP\s*Dome|IPZoom|Dome|PTZ|Bullet|Thermal|Fisheye|Camera/i;
/**
 * Camera models: Dahua IPC-/DH-IPC-/SD (speed dome)/TPC (thermal), Hikvision DS-2CD/2DE/2DF/2TD...,
 * CP Plus CP-UNC (network camera)/CP-UNP (network PTZ)/CP-VNC.
 */
const CAMERA_MODEL_RE = /(^|[-_\s])IPC([-_\s]|$)|^(DHI?-)?(SD|TPC|PTZ)\d|^DS-2(CD|DE|DF|DY|TD|XS|XE|CV)|^CP-(UNC|UNP|VNC)-/i;

/** Matches a key that holds a count of the device's own video inputs (not remote/IP channels). */
const INPUT_COUNT_KEY_RE = /^(Max)?(Video)?In(put)?(Channels?|Num)$/i;
const GENERIC_COUNT_KEYS = Object.freeze(['channels', 'count', 'result']);

/**
 * True when the type or model clearly names a recorder.
 * @param {{ deviceType?: string, model?: string }} info @returns {boolean}
 */
export const looksLikeRecorder = ({ deviceType = '', model = '' } = {}) =>
  RECORDER_RE.test(String(deviceType)) || RECORDER_RE.test(String(model)) || RECORDER_MODEL_RE.test(String(model).trim());

/**
 * True when the type or model clearly names a camera (and not a recorder).
 * @param {{ deviceType?: string, model?: string }} info @returns {boolean}
 */
export function looksLikeCamera(info = {}) {
  if (looksLikeRecorder(info)) return false;
  return CAMERA_TYPE_RE.test(String(info.deviceType ?? '')) || CAMERA_MODEL_RE.test(String(info.model ?? '').trim());
}

/**
 * The device kind; unclear devices are recorders.
 * @param {{ deviceType?: string, model?: string }|null|undefined} info @returns {DeviceKind}
 */
export const deviceKindOf = (info) => (info && looksLikeCamera(info) ? DEVICE_KIND.CAMERA : DEVICE_KIND.RECORDER);

/**
 * A copy of the device info with `deviceKind` added; null stays null.
 * @template {object} T
 * @param {T|null} info @returns {(T & { deviceKind: DeviceKind })|null}
 */
export const withDeviceKind = (info) => (info ? Object.freeze({ ...info, deviceKind: deviceKindOf(info) }) : null);

const toCount = (value) => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? Math.min(n, MAX_OWN_INPUTS) : null;
};

const countInObject = (obj) => {
  if (!obj || typeof obj !== 'object') return null;
  const named = Object.keys(obj).find((k) => INPUT_COUNT_KEY_RE.test(k.replace(/^.*\./, '')));
  if (named !== undefined) return toCount(obj[named]);
  const generic = Object.keys(obj).find((k) => GENERIC_COUNT_KEYS.includes(k.toLowerCase()));
  return generic === undefined ? null : toCount(obj[generic]);
};

/**
 * Reads a camera's own video input count from a loosely shaped answer: a number, a flat object
 * ({ MaxVideoInputChannels: 1 }, { result: 1 }, "definition.VideoInChannels" keys) or one level
 * down ({ definition: {...} }, { table: {...} }, { caps: {...} }). Capped at MAX_OWN_INPUTS.
 * @param {unknown} answer @returns {number|null} null when nothing usable was found
 */
export function inputCountFrom(answer) {
  if (typeof answer === 'number' || typeof answer === 'string') return toCount(answer);
  if (!answer || typeof answer !== 'object') return null;
  const direct = countInObject(answer);
  if (direct !== null) return direct;
  const nested = ['definition', 'table', 'caps', 'info'].map((k) => countInObject(answer[k])).find((n) => n !== null);
  return nested ?? null;
}
