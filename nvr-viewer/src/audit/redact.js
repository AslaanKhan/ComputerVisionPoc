// What may go into an audit row's details (spec §3.12): never secrets, tokens, passwords, keys or links
// that carry a token. Keys are judged by their words (camelCase and snake_case split), so `tokenHash` and
// `newPassword` go while `passkeyId` and `featureKey` stay; values that look like credentials go whatever
// their key. Strings, arrays, depth and the whole document are capped. Pure.

import { isIP } from 'node:net';

export const REDACTED = '[redacted]';
const MAX_STRING = 500;
const MAX_ARRAY = 100;
const MAX_DEPTH = 6;
const MAX_KEYS = 100;
const MAX_JSON = 8192;

/** A key with any of these words is a secret... */
const SECRET_WORDS = new Set(['password', 'passwd', 'passphrase', 'pwd', 'secret', 'secrets', 'token', 'tokens',
  'phc', 'hash', 'cookie', 'cookies', 'authorization', 'credential', 'credentials', 'otp', 'totp', 'link', 'links',
  'url', 'urls', 'dek', 'kek', 'ciphertext', 'signature', 'private', 'recovery']);
/** ...unless its last word says it is only a reference to one. */
const SAFE_LAST_WORDS = new Set(['id', 'ids', 'count', 'at', 'version', 'kind', 'type', 'name', 'prefix', 'expires']);
/** Whole keys that are secrets (an API key's value, a raw key). */
const SECRET_KEYS = new Set(['apikey', 'key', 'masterkey', 'privatekey', 'recoverycodes']);
/** Values that are credentials whatever their key. */
const SECRET_VALUE = /^(nvrk_|bearer\s|basic\s|\$argon2|\$2[aby]\$|eyJ[\w-]+\.[\w-]+\.)/i;

const wordsOf = (key) => key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** @param {string} key @returns {boolean} */
export function isSecretKey(key) {
  const words = wordsOf(key);
  if (SECRET_KEYS.has(words.join(''))) return true;
  if (SAFE_LAST_WORDS.has(words.at(-1))) return false;
  return words.some((w) => SECRET_WORDS.has(w));
}

function clean(value, depth) {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    if (SECRET_VALUE.test(value)) return REDACTED;
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  }
  if (depth >= MAX_DEPTH) return '[too deep]';
  if (Array.isArray(value)) return value.slice(0, MAX_ARRAY).map((v) => clean(v, depth + 1));
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === 'object') {
    const entries = Object.entries(value).slice(0, MAX_KEYS)
      .map(([k, v]) => [k, isSecretKey(k) ? REDACTED : clean(v, depth + 1)]);
    return Object.fromEntries(entries);
  }
  return null; // functions, symbols, bigints: nothing worth keeping
}

/**
 * Details safe to store: a plain object, redacted and capped (an oversized one is replaced by a marker).
 * @param {unknown} details
 * @returns {Record<string, unknown>}
 */
export function redactDetails(details) {
  if (details === null || details === undefined || typeof details !== 'object' || Array.isArray(details)) return {};
  const out = clean(details, 0);
  return JSON.stringify(out).length > MAX_JSON ? { truncated: true } : out;
}

/**
 * An IP address as stored (the spec keeps it whole), or null when it is not one. An IPv6 zone is dropped.
 * @param {unknown} ip
 * @returns {string|null}
 */
export function cleanIp(ip) {
  if (typeof ip !== 'string') return null;
  const bare = ip.split('%')[0];
  return isIP(bare) ? bare : null;
}

/** A short free-text field (user agent, label), capped; null when empty. */
export const clip = (s, max) => (typeof s === 'string' && s.length > 0 ? s.slice(0, max) : null);
