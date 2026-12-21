// Encrypted RPC ("sec*" methods) for CP Plus / Dahua recorders. Methods that carry secrets
// (e.g. LogicDeviceManager.secGetCameraAll / secSetCamera, which include camera passwords)
// take their params as an envelope: a fresh AES-128 key per call, RSA-encrypted with the
// recorder's public key (Security.getEncryptInfo) and sent hex in `salt`; the JSON params are
// AES-128-ECB, zero-padded, base64 in `content`. The reply's `content` uses the same AES key.
import { constants, createCipheriv, createDecipheriv, createPublicKey, publicEncrypt, randomInt } from 'node:crypto';
import { IsapiError } from '../isapi/client.js';

const AES_BLOCK = 16;
const KEY_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const CIPHER = 'AES-128';

const toB64Url = (hex) => Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex').toString('base64url');

/**
 * Parses the recorder's `pub` string ("N:<hex>,E:<hex>") into a Node public key.
 * @param {string} pub @returns {import('node:crypto').KeyObject}
 */
export function publicKeyFromPub(pub) {
  const parts = Object.fromEntries(String(pub).split(',').map((p) => p.split(':').map((s) => s.trim())));
  if (!/^[0-9a-f]+$/i.test(parts.N ?? '') || !/^[0-9a-f]+$/i.test(parts.E ?? '')) {
    throw new IsapiError('BAD_RESPONSE', 'The recorder sent an unreadable encryption key.');
  }
  return createPublicKey({ key: { kty: 'RSA', n: toB64Url(parts.N), e: toB64Url(parts.E) }, format: 'jwk' });
}

/** A random 16-character AES key (as the recorder's own web client generates). @returns {Buffer} */
export function randomAesKey() {
  let key = '';
  for (let i = 0; i < AES_BLOCK; i += 1) key += KEY_CHARS[randomInt(KEY_CHARS.length)];
  return Buffer.from(key, 'latin1');
}

/** AES-128-ECB with zero padding. @param {Buffer} key @param {string} text @returns {string} base64 */
export function aesEncrypt(key, text) {
  const data = Buffer.from(text, 'utf8');
  const padded = Buffer.alloc(Math.ceil((data.length || 1) / AES_BLOCK) * AES_BLOCK);
  data.copy(padded);
  const cipher = createCipheriv('aes-128-ecb', key, null).setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');
}

/** Reverses aesEncrypt; strips zero (or PKCS7) padding. @param {Buffer} key @param {string} b64 */
export function aesDecrypt(key, b64) {
  const decipher = createDecipheriv('aes-128-ecb', key, null).setAutoPadding(false);
  const out = Buffer.concat([decipher.update(Buffer.from(b64, 'base64')), decipher.final()]);
  let end = out.length;
  const last = out[end - 1];
  if (last > 0 && last <= AES_BLOCK && out.subarray(end - last).every((b) => b === last)) end -= last;
  while (end > 0 && out[end - 1] === 0) end -= 1;
  return out.subarray(0, end).toString('utf8');
}

/**
 * Builds the encrypted params envelope for a sec* call.
 * @param {import('node:crypto').KeyObject} publicKey @param {object|null} params @param {Buffer} aesKey
 */
export function sealParams(publicKey, params, aesKey) {
  const salt = publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_PADDING }, aesKey).toString('hex');
  return { salt, cipher: CIPHER, content: aesEncrypt(aesKey, JSON.stringify(params ?? {})) };
}

/** Decrypts a sec* reply's params (`{content}`); passes plain params through. */
export function openReply(aesKey, params) {
  if (!params || typeof params.content !== 'string') return params ?? {};
  try {
    return JSON.parse(aesDecrypt(aesKey, params.content));
  } catch {
    throw new IsapiError('BAD_RESPONSE', 'Could not read the recorder\'s encrypted reply.');
  }
}

const keyCache = new WeakMap();

/** The recorder's public key, fetched once per session. */
async function sessionKey(session) {
  if (keyCache.has(session)) return keyCache.get(session);
  const reply = await session.rpc('Security.getEncryptInfo');
  if (reply.error || !reply.params?.pub) throw new IsapiError('BAD_RESPONSE', 'The recorder did not provide an encryption key.');
  const key = publicKeyFromPub(reply.params.pub);
  keyCache.set(session, key);
  return key;
}

/**
 * Calls an encrypted (sec*) method and returns its decrypted params.
 * @param {object} session  a CpplusSession @param {string} method @param {object|null} [params]
 * @returns {Promise<object>}
 */
export async function secureRpc(session, method, params = null) {
  const reply = await secureCall(session, method, params);
  if (reply.error || reply.result === false) {
    const detail = reply.error ? `: ${reply.error.message || reply.error.code}` : '';
    throw new IsapiError('BAD_RESPONSE', `${method} was rejected${detail}.`);
  }
  return reply.params;
}

/**
 * Calls an encrypted (sec*) method and returns the whole reply with its params decrypted.
 * Does not throw on a recorder-side error (for the debug console).
 * @param {object} session @param {string} method @param {object|null} [params]
 */
export async function secureCall(session, method, params = null) {
  const publicKey = await sessionKey(session);
  const aesKey = randomAesKey();
  const reply = await session.rpc(method, sealParams(publicKey, params, aesKey));
  return { ...reply, params: openReply(aesKey, reply.params) };
}
