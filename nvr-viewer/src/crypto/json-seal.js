// Encrypts what the JSON files keep, for the desktop app (NVR_APP_JSON_KEY): recorder passwords and
// settings backups on a person's own PC. The key is the desktop app's, kept by Windows for that person
// (Electron safeStorage); it reaches this process in memory and is never written by it. Without a key
// the JSON files stay as they always were (the original single-PC mode).
import { createSecretKey } from 'node:crypto';
import { CryptoError, decrypt, encrypt } from './envelope.js';

const PREFIX = 'sealed:';
const KEY_BYTES = 32;
const KEY_VERSION = 1;
/** Sealed values are bound to their place, so one copied elsewhere does not open. */
const aadOf = (place) => `nvr:json:${place}`;

/** @typedef {{ seal: (text: string, place: string) => string, open: (value: string, place: string) => string }} JsonSeal */

/** Keeps every value as it is (no key: the files are as they always were). @type {Readonly<JsonSeal>} */
export const NO_SEAL = Object.freeze({
  seal: (text) => text,
  open: (value) => {
    if (typeof value === 'string' && value.startsWith(PREFIX)) throw new CryptoError('This file is encrypted and its key (NVR_APP_JSON_KEY) is not set.');
    return value;
  },
});

/**
 * @param {string|undefined} rawKey  32 bytes as base64; unset gives NO_SEAL
 * @returns {Readonly<JsonSeal>}
 */
export function createJsonSeal(rawKey) {
  if (!rawKey) return NO_SEAL;
  const bytes = Buffer.from(rawKey, 'base64');
  if (bytes.length !== KEY_BYTES) throw new CryptoError('NVR_APP_JSON_KEY must be 32 bytes as base64.');
  const key = createSecretKey(bytes);
  bytes.fill(0);
  return Object.freeze({
    seal: (text, place) => (text ? PREFIX + encrypt(key, KEY_VERSION, Buffer.from(text, 'utf8'), aadOf(place)).toString('base64') : text),
    open: (value, place) => (typeof value === 'string' && value.startsWith(PREFIX)
      ? decrypt(key, Buffer.from(value.slice(PREFIX.length), 'base64'), aadOf(place)).toString('utf8') : value),
  });
}
