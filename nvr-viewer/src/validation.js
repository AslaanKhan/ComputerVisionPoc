import { isIP } from 'node:net';
import { z } from 'zod';
import { VENDORS } from './nvr-service.js';

const HOSTNAME_RE = /^(?=.{1,253}$)([a-zA-Z0-9-]{1,63}\.)*[a-zA-Z0-9-]{1,63}$/;
const SAFE_TEXT_RE = /^[^\x00-\x1f"\\]+$/;
/** Like SAFE_TEXT_RE but also accepts "" (an optional field left empty means "not set"). */
const SAFE_OPTIONAL_TEXT_RE = /^[^\x00-\x1f"\\]*$/;
const DEFAULT_HTTP_PORT = 80;
const DEFAULT_RTSP_PORT = 554;
const DEFAULT_SDK_PORT = 25001;
/** Hikvision ISUP keys: 8-32 visible ASCII characters (the gateway hands at most 32 to the SDK). */
const ISUP_KEY_RE = /^[\x21-\x7e]*$/;
const MIN_ISUP_KEY = 8;
const MAX_ISUP_KEY = 32;
/** A pinned TLS certificate fingerprint (SHA-256, hex), or '' for none. */
const TLS_PIN_RE = /^(?:[a-f0-9]{64})?$/;
/** Device IDs the ISUP gateway accepts in its key list. */
export const ISUP_DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * A Hikvision recorder at another site: it dials in over ISUP and proves itself with its ISUP
 * key, so it has no user name or password here.
 * @param {{ vendor?: string, host?: string, registrationId?: string }} v
 */
export const isIsupRecorder = (v) => v.vendor === 'hikvision' && !v.host && Boolean(v.registrationId);

const port = (fallback) => z.preprocess(
  (v) => (v === undefined || v === null || v === '' ? fallback : Number(v)),
  z.number({ message: 'must be a number' }).int('must be a whole number').min(1).max(65535),
);

const nvrSchema = z.object({
  name: z.string().trim().max(60, 'up to 60 characters').optional().default(''),
  // Optional: a remote (Auto Connect) recorder dials in and has no address to dial.
  host: z.string().trim().optional().default('').refine(
    (h) => h === '' || HOSTNAME_RE.test(h) || isIP(h) === 6,
    'enter an IP address or hostname only, without http://, a path or a :port (use the port fields)',
  ),
  httpPort: port(DEFAULT_HTTP_PORT),
  rtspPort: port(DEFAULT_RTSP_PORT),
  sdkPort: port(DEFAULT_SDK_PORT),
  useHttps: z.boolean().optional().default(false),
  vendor: z.enum(VENDORS, { message: `one of ${VENDORS.join(', ')}` }).optional().default('auto'),
  registrationId: z.string().trim().max(64).regex(SAFE_OPTIONAL_TEXT_RE, 'no quotes, backslashes or control characters').optional().default(''),
  // Required for every recorder except a Hikvision one at another site (see isIsupRecorder).
  username: z.string().trim().max(32, 'up to 32 characters')
    .regex(SAFE_OPTIONAL_TEXT_RE, 'no quotes, backslashes or control characters').optional().default(''),
  password: z.string().max(64, 'up to 64 characters')
    .refine((p) => !/[\x00-\x1f]/.test(p), 'no control characters').optional().default(''),
  // The ISUP key typed on a Hikvision recorder at another site. Empty: the gateway's shared key applies.
  isupKey: z.string().max(MAX_ISUP_KEY, `up to ${MAX_ISUP_KEY} characters`)
    .regex(ISUP_KEY_RE, 'letters, digits and symbols only, no spaces')
    .refine((k) => k === '' || k.length >= MIN_ISUP_KEY, `at least ${MIN_ISUP_KEY} characters`)
    .optional().default(''),
  // What "Find it" found; only changes how the page words things. Missing = recorder.
  deviceKind: z.enum(['recorder', 'camera'], { message: 'recorder or camera' }).optional(),
  // CP Plus Auto Connect: the SHA-256 fingerprint of the recorder's TLS certificate, pinned on its
  // first sign-in. Missing = keep the pinned one; "" = clear it (pinned again on the next sign-in).
  tlsPin: z.string().trim().transform((p) => p.replace(/:/g, '').toLowerCase())
    .refine((p) => TLS_PIN_RE.test(p), '64 hexadecimal digits (a SHA-256 fingerprint), or empty to clear it').optional(),
}).refine((v) => v.name === '' || SAFE_TEXT_RE.test(v.name), { path: ['name'], message: 'no quotes or control characters' })
  // Must be reachable somehow: a direct address, or a Registration ID for Auto Connect.
  .refine((v) => v.host !== '' || v.registrationId !== '', {
    path: ['host'], message: 'enter the recorder address (or, for a recorder at another site, its registration ID)',
  })
  .refine((v) => !isIsupRecorder(v) || ISUP_DEVICE_ID_RE.test(v.registrationId), {
    path: ['registrationId'], message: 'letters, digits, dashes and underscores only',
  })
  .refine((v) => isIsupRecorder(v) || v.username !== '', { path: ['username'], message: 'required' })
  .refine((v) => isIsupRecorder(v) || v.password !== '', { path: ['password'], message: 'required' });

/**
 * @typedef {object} NvrInput
 * @property {string} name
 * @property {string} host
 * @property {number} httpPort
 * @property {number} rtspPort
 * @property {number} sdkPort  private-protocol (SDK) port, used only by the "cpplus" vendor
 * @property {boolean} useHttps
 * @property {'auto'|'hikvision'|'dahua'|'cpplus'} vendor  recorder platform; auto = detect on connect
 * @property {string} registrationId  Auto Connect device id (optional; "cpplus" remote use)
 * @property {string} username  '' for a Hikvision recorder at another site (ISUP)
 * @property {string} password  '' for a Hikvision recorder at another site (ISUP)
 * @property {string} isupKey  that recorder's own ISUP key; '' for every other recorder
 * @property {'recorder'|'camera'} [deviceKind]  a recorder, or a single camera added on its own
 * @property {string} [tlsPin]  CP Plus Auto Connect: pinned certificate fingerprint; '' clears it
 */

/**
 * Validates untrusted NVR connection input from the browser.
 * @param {unknown} input
 * @returns {{ ok: true, value: NvrInput } | { ok: false, errors: string[] }}
 */
export function validateNvrInput(input) {
  const result = nvrSchema.safeParse(input ?? {});
  if (!result.success) {
    return {
      ok: false,
      errors: result.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`),
    };
  }
  const value = result.data;
  const name = value.name || value.host || value.registrationId;
  // Keep only what the connection uses: a login, or (ISUP) a key, never both.
  const credentials = isIsupRecorder(value) ? { username: '', password: '' } : { isupKey: '' };
  return { ok: true, value: Object.freeze({ ...value, ...credentials, name }) };
}
