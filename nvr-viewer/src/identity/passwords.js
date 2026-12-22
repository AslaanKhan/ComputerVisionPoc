// Password hashing (spec §10.2): argon2id from node:crypto (Node 24.7+), OWASP 2024 baseline
// parameters, stored as PHC strings. Hashing runs in libuv's thread pool; a semaphore allows at most
// half the pool at once (2 by default, 6 with the image's UV_THREADPOOL_SIZE=12: about 120 MB peak)
// and a bounded queue behind them, so a sign-in flood cannot exhaust memory or CPU, nor stall the
// file, DNS and zlib work that shares the pool. The interface hides the implementation: @node-rs/argon2 is the fallback if a
// platform ever lacks crypto.argon2.
import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';
import { encodePhc, decodePhc } from './phc.js';
import { createSemaphore } from './semaphore.js';
import { normalizePassword, charCount, PASSWORD_MAX } from './password-policy.js';

export { encodePhc, decodePhc } from './phc.js';
export {
  checkPasswordPolicy, isCommonPassword, loadCommonPasswords, PASSWORD_MIN, PASSWORD_MAX,
} from './password-policy.js';

/** The parameters new hashes use. Raising them makes needsRehash() true for older hashes. */
export const HASH_PARAMS = Object.freeze({ memory: 19456, passes: 2, parallelism: 1, tagLength: 32, saltLength: 16 });
const DEFAULT_THREADPOOL_SIZE = 4; // libuv's own default
const MAX_QUEUE = 256;
/** What the dummy hash of verify() hashes: fixed, never a real password. */
const DUMMY_MESSAGE = Buffer.from('nvr-viewer dummy password', 'utf8');
const DUMMY_SALT = Buffer.alloc(16, 0x5a);

/**
 * How many hashes may run at once: half of libuv's thread pool (UV_THREADPOOL_SIZE, default 4),
 * at least one.
 * @param {Record<string, string|undefined>} [env] @returns {number}
 */
export function hashConcurrency(env = process.env) {
  const raw = String(env.UV_THREADPOOL_SIZE ?? '');
  const pool = /^[1-9]\d{0,3}$/.test(raw) ? Number(raw) : DEFAULT_THREADPOOL_SIZE;
  return Math.max(1, Math.floor(pool / 2));
}

/** Thrown when too many hashes are already waiting; answer 503 "busy, try again". */
export class PasswordHashBusyError extends Error {
  constructor() { super('password hashing is busy'); this.name = 'PasswordHashBusyError'; this.code = 'PASSWORD_HASH_BUSY'; }
}

/** node:crypto's callback API as a promise. @param {object} params @returns {Promise<Buffer>} */
const nodeArgon2 = (params) => new Promise((resolve, reject) => {
  argon2('argon2id', params, (err, key) => (err ? reject(err) : resolve(key)));
});

/**
 * @param {{ argon2Impl?: (params: object) => Promise<Buffer>, maxConcurrent?: number, maxQueue?: number,
 *   params?: typeof HASH_PARAMS }} [options] argon2Impl: injectable for tests
 */
export function createPasswordHasher({
  argon2Impl = nodeArgon2, maxConcurrent = hashConcurrency(), maxQueue = MAX_QUEUE, params = HASH_PARAMS,
} = {}) {
  const sem = createSemaphore({ max: maxConcurrent, maxQueue, onFull: () => new PasswordHashBusyError() });
  /** @param {object} p argon2 parameters (message, nonce, memory, passes, parallelism, tagLength, …) */
  const raw = (p) => sem.run(() => argon2Impl(p));

  /** @param {string} password @returns {Promise<string>} a PHC string */
  const hash = async (password) => {
    const pw = normalizePassword(password);
    if (charCount(pw) > PASSWORD_MAX) throw new RangeError(`password longer than ${PASSWORD_MAX} characters`);
    const salt = randomBytes(params.saltLength);
    const { memory, passes, parallelism, tagLength } = params;
    const tag = await raw({ message: Buffer.from(pw, 'utf8'), nonce: salt, memory, passes, parallelism, tagLength });
    return encodePhc({ algorithm: 'argon2id', version: 19, memory, passes, parallelism, salt, hash: tag });
  };

  /**
   * A hash with today's parameters whose answer is thrown away, so a refusal before the real hash
   * (an unreadable stored hash, an over-long password) takes as long as a wrong password does.
   */
  const dummyHash = () => {
    const { memory, passes, parallelism, tagLength } = params;
    return raw({ message: DUMMY_MESSAGE, nonce: DUMMY_SALT, memory, passes, parallelism, tagLength });
  };

  /** @param {string} phc @param {string} password @returns {Promise<boolean>} */
  const verify = async (phc, password) => {
    const pw = normalizePassword(password);
    let parts;
    try { parts = decodePhc(phc); } catch { parts = null; }
    if (!parts || charCount(pw) > PASSWORD_MAX) {
      await dummyHash();
      return false;
    }
    const tag = await raw({
      message: Buffer.from(pw, 'utf8'), nonce: parts.salt, memory: parts.memory, passes: parts.passes,
      parallelism: parts.parallelism, tagLength: parts.hash.length,
    });
    return tag.length === parts.hash.length && timingSafeEqual(tag, parts.hash);
  };

  /** @param {string} phc @returns {boolean} true when the stored hash is weaker than `params` (or unreadable) */
  const needsRehash = (phc) => {
    let parts;
    try { parts = decodePhc(phc); } catch { return true; }
    return parts.memory < params.memory || parts.passes < params.passes
      || parts.hash.length < params.tagLength || parts.salt.length < params.saltLength;
  };

  return Object.freeze({ hash, verify, needsRehash, raw, stats: sem.stats });
}

const shared = createPasswordHasher();

/** Hashes a password (NFKC-normalised) into a PHC string. */
export const hashPassword = shared.hash;
/** Checks a password against a PHC string; false (never an error) for a corrupt hash. */
export const verifyPassword = shared.verify;
/** True when a stored hash should be replaced after a successful sign-in. */
export const needsRehash = shared.needsRehash;
/** Raw argon2id through the same concurrency limit (the known-answer test uses it). */
export const argon2Raw = shared.raw;
