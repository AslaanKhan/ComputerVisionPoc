// Envelope encryption (spec §3.10). Values are AES-256-GCM encrypted in the versioned format
//   0x01 | key version (u32, big-endian) | iv (12 bytes) | tag (16 bytes) | ciphertext
// The AAD binds a value to its place, so a ciphertext copied elsewhere does not decrypt:
//   "nvr:field:<org id>:<table>:<row id>:<column>" for a column value,
//   "nvr:dek:<org id>:v<n>"                        for a wrapped data key.
// Each kind has its own domain prefix and a fixed number of parts, and no part may contain ':', so
// two different places never give the same AAD. The 5 header bytes are authenticated too (they are
// prepended to the AAD), so a changed key version is caught as tampering.
// Ciphertext may arrive as any Uint8Array (PGlite returns bytea that way), not only as a Buffer.
// Errors never carry key material, plaintext or ciphertext.
import { createCipheriv, createDecipheriv, createSecretKey, randomBytes, KeyObject } from 'node:crypto';

export const FORMAT_VERSION = 0x01;
const HEADER = 5;
const IV = 12;
const TAG = 16;
const KEY_BYTES = 32;
const MAX_KEY_VERSION = 0xffff_ffff;
const AAD_PART = /^[A-Za-z0-9_.-]{1,128}$/;

/** A refusal from this module: a bad format or a failed decryption. Never carries secret data. */
export class CryptoError extends Error {
  /** @param {string} message */
  constructor(message) { super(message); this.name = 'CryptoError'; }
}

/** @param {KeyObject} key */
function checkKey(key) {
  if (!(key instanceof KeyObject) || key.type !== 'secret' || key.symmetricKeySize !== KEY_BYTES) {
    throw new TypeError('expected a 32-byte secret KeyObject');
  }
}

/** @param {number} v */
function checkKeyVersion(v) {
  if (!Number.isInteger(v) || v < 0 || v > MAX_KEY_VERSION) throw new TypeError('key version must be a u32');
}

/** @param {string} aad */
function checkAad(aad) {
  if (typeof aad !== 'string' || aad.length === 0) throw new TypeError('aad must be a non-empty string');
}

const fullAad = (header, aad) => Buffer.concat([header, Buffer.from(aad, 'utf8')]);

/** @param {unknown[]} parts */
function checkAadParts(parts) {
  for (const part of parts) {
    if (typeof part !== 'string' || !AAD_PART.test(part)) throw new TypeError('aad parts must be plain identifiers');
  }
}

/**
 * The AAD of an encrypted column value: "nvr:field:<org id>:<table>:<row id>:<column>".
 * @param {string} orgId @param {string} table @param {string} rowId @param {string} column
 * @returns {string}
 */
export function fieldAad(orgId, table, rowId, column) {
  checkAadParts([orgId, table, rowId, column]);
  return `nvr:field:${orgId}:${table}:${rowId}:${column}`;
}

/** Any Uint8Array as a Buffer over the same memory (no copy); anything else unchanged. */
const asBuffer = (bytes) => (bytes instanceof Uint8Array && !Buffer.isBuffer(bytes)
  ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  : bytes);

/**
 * @param {KeyObject} key a 32-byte secret key
 * @param {number} keyVersion the version of `key`, stored in the header (u32)
 * @param {Buffer} plaintext
 * @param {string} aad where the value lives, e.g. fieldAad(…)
 * @returns {Buffer}
 */
export function encrypt(key, keyVersion, plaintext, aad) {
  checkKey(key);
  checkKeyVersion(keyVersion);
  checkAad(aad);
  const header = Buffer.alloc(HEADER);
  header[0] = FORMAT_VERSION;
  header.writeUInt32BE(keyVersion, 1);
  const iv = randomBytes(IV);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG });
  cipher.setAAD(fullAad(header, aad));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([header, iv, cipher.getAuthTag(), ciphertext]);
}

/**
 * The key version a value was encrypted with (to pick the key), after checking the format.
 * @param {Uint8Array} value
 * @returns {number}
 */
export function readKeyVersion(value) {
  const blob = asBuffer(value);
  if (!Buffer.isBuffer(blob) || blob.length < HEADER + IV + TAG) throw new CryptoError('ciphertext too short');
  if (blob[0] !== FORMAT_VERSION) throw new CryptoError(`unsupported ciphertext format ${blob[0]}`);
  return blob.readUInt32BE(1);
}

/**
 * @param {KeyObject | ((keyVersion: number) => KeyObject|null|undefined)} keyFor the key, or a lookup by version
 * @param {Uint8Array} value a Buffer, or the Uint8Array PGlite returns for bytea
 * @param {string} aad must equal the AAD used to encrypt
 * @returns {Buffer} the plaintext
 * @throws {CryptoError}
 */
export function decrypt(keyFor, value, aad) {
  checkAad(aad);
  const blob = asBuffer(value);
  const version = readKeyVersion(blob);
  const key = typeof keyFor === 'function' ? keyFor(version) : keyFor;
  if (!key) throw new CryptoError(`no key for version ${version}`);
  checkKey(key);
  const iv = blob.subarray(HEADER, HEADER + IV);
  const tag = blob.subarray(HEADER + IV, HEADER + IV + TAG);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG });
    decipher.setAAD(fullAad(blob.subarray(0, HEADER), aad));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(blob.subarray(HEADER + IV + TAG)), decipher.final()]);
  } catch {
    throw new CryptoError('decryption failed'); // wrong key, wrong AAD or tampered data: deliberately one message
  }
}

/** @returns {KeyObject} a new random 256-bit data key (DEK) */
export function generateDek() {
  return createSecretKey(randomBytes(KEY_BYTES));
}

/**
 * The AAD of a wrapped data key: "nvr:dek:<org id>:v<version>".
 * @param {string} orgId @param {number} version
 * @returns {string}
 */
export function dekAad(orgId, version) {
  checkKeyVersion(version);
  checkAadParts([orgId]);
  return `nvr:dek:${orgId}:v${version}`;
}

/**
 * Wraps an org's data key with the master key: the bytes stored in org_keys.wrapped_dek.
 * @param {KeyObject} masterKey @param {number} masterVersion version of the master key (kek)
 * @param {KeyObject} dek @param {string} orgId @param {number} dekVersion
 * @returns {Buffer}
 */
export function wrapDek(masterKey, masterVersion, dek, orgId, dekVersion) {
  checkKey(dek);
  const raw = dek.export();
  try {
    return encrypt(masterKey, masterVersion, raw, dekAad(orgId, dekVersion));
  } finally {
    raw.fill(0);
  }
}

/**
 * @param {KeyObject | ((v: number) => KeyObject|null|undefined)} masterKey
 * @param {Uint8Array} wrapped @param {string} orgId @param {number} dekVersion
 * @returns {KeyObject}
 * @throws {CryptoError}
 */
export function unwrapDek(masterKey, wrapped, orgId, dekVersion) {
  const raw = decrypt(masterKey, wrapped, dekAad(orgId, dekVersion));
  try {
    if (raw.length !== KEY_BYTES) throw new CryptoError('wrapped data key has the wrong length');
    return createSecretKey(raw);
  } finally {
    raw.fill(0);
  }
}
