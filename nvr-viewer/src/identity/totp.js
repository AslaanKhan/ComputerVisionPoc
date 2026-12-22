// TOTP codes and recovery codes (user-management spec §10.4, ASVS V2.8), with `otpauth` 9.6.0.
// Pure helpers: no database, no clock of their own (the caller passes `now`).
//   - a secret is 20 random bytes (base32 in the otpauth:// URI the UI draws as a QR code);
//   - a code is checked with window 1 (±30 s), and the matched time step is returned so the caller can
//     refuse a step already used (the replay guard, V2.8.4);
//   - recovery codes are 10 random base32 characters shown as "xxxxx-xxxxx"; only sha256 of the
//     normalised code is stored.
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { Secret, TOTP } from 'otpauth';

export const ISSUER = 'NVR Viewer';
export const PERIOD_SECONDS = 30;
export const RECOVERY_CODE_COUNT = 10;
const SECRET_BYTES = 20;
const CODE_RE = /^\d{6}$/;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_LENGTH = 10;

/** @returns {string} a new secret, base32 (32 characters) */
export const newTotpSecret = () => new Secret({ buffer: randomBytes(SECRET_BYTES).buffer }).base32;

/** @param {string} base32 @param {string} [label] */
const totpOf = (base32, label = 'account') => new TOTP({
  issuer: ISSUER, label, algorithm: 'SHA1', digits: 6, period: PERIOD_SECONDS, secret: Secret.fromBase32(base32),
});

/**
 * The otpauth:// URI for an authenticator app.
 * @param {string} base32 @param {string} accountName  the user's email
 * @returns {string}
 */
export const totpUri = (base32, accountName) => totpOf(base32, accountName).toString();

/** The 30-second time step of a moment. @param {number} nowMs */
export const timeStep = (nowMs) => Math.floor(nowMs / 1000 / PERIOD_SECONDS);

/**
 * Checks a 6-digit code against the secret at `nowMs`, allowing one step either side.
 * @param {string} base32 @param {unknown} code @param {number} nowMs
 * @returns {number|null} the time step the code belongs to, or null when it is not valid now
 */
export function matchTotp(base32, code, nowMs) {
  const token = typeof code === 'string' ? code.replace(/\s+/g, '') : '';
  if (!CODE_RE.test(token)) return null;
  const delta = totpOf(base32).validate({ token, timestamp: nowMs, window: 1 });
  return delta === null ? null : timeStep(nowMs) + delta;
}

/** The current code (tests and the confirm step's examples only). @param {string} base32 @param {number} nowMs */
export const totpCodeAt = (base32, nowMs) => totpOf(base32).generate({ timestamp: nowMs });

/** @returns {string} one recovery code, "xxxxx-xxxxx" in lower case */
function recoveryCode() {
  let out = '';
  for (let i = 0; i < RECOVERY_LENGTH; i += 1) out += BASE32[randomInt(BASE32.length)];
  return `${out.slice(0, 5)}-${out.slice(5)}`.toLowerCase();
}

/** @returns {string[]} a new set of recovery codes */
export const newRecoveryCodes = () => Array.from({ length: RECOVERY_CODE_COUNT }, recoveryCode);

/**
 * What is stored for a recovery code: sha256 of the code without spaces or dashes, in upper case, so
 * "abcde-fghij", "ABCDEFGHIJ" and "abcde fghij" are the same code. Null for something that can't be one.
 * @param {unknown} code @returns {Buffer|null}
 */
export function recoveryCodeHash(code) {
  const plain = typeof code === 'string' ? code.replace(/[\s-]+/g, '').toUpperCase() : '';
  if (plain.length !== RECOVERY_LENGTH || [...plain].some((c) => !BASE32.includes(c))) return null;
  return createHash('sha256').update(plain, 'utf8').digest();
}
