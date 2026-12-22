// PHC string format for argon2id hashes:
//   $argon2id$v=19$m=<KiB>,t=<passes>,p=<lanes>$<salt, base64 no padding>$<hash, base64 no padding>
// Decoding is strict and bounds every parameter, so a corrupt or planted hash cannot make verification
// use absurd memory or time.

const PHC = /^\$argon2id\$v=(\d+)\$m=(\d{1,7}),t=(\d{1,2}),p=(\d{1,2})\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;
const ARGON2_VERSION = 19;
const LIMITS = Object.freeze({
  memory: [8, 65_536], // KiB: at most 64 MiB (new hashes use 19 MiB)
  passes: [1, 4], // new hashes use 2
  parallelism: [1, 16],
  salt: [8, 64],
  hash: [16, 64],
});

/** @typedef {{ algorithm: 'argon2id', version: number, memory: number, passes: number, parallelism: number,
 *   salt: Buffer, hash: Buffer }} PhcParts */

const b64 = (buf) => buf.toString('base64').replace(/=+$/, '');

/** Decodes unpadded base64 strictly: re-encoding must give the same text. */
function unb64(text) {
  const buf = Buffer.from(text, 'base64');
  return b64(buf) === text ? buf : null;
}

const within = (value, [lo, hi]) => Number.isInteger(value) && value >= lo && value <= hi;

/**
 * @param {PhcParts} parts
 * @returns {string}
 */
export function encodePhc({ algorithm, version, memory, passes, parallelism, salt, hash }) {
  if (algorithm !== 'argon2id') throw new TypeError('only argon2id is supported');
  return `$argon2id$v=${version}$m=${memory},t=${passes},p=${parallelism}$${b64(salt)}$${b64(hash)}`;
}

/**
 * @param {string} phc
 * @returns {PhcParts}
 * @throws {TypeError} when the string is malformed or a parameter is out of bounds
 */
export function decodePhc(phc) {
  const m = typeof phc === 'string' ? PHC.exec(phc) : null;
  if (!m) throw new TypeError('not an argon2id PHC string');
  const [version, memory, passes, parallelism] = m.slice(1, 5).map(Number);
  const salt = unb64(m[5]);
  const hash = unb64(m[6]);
  if (version !== ARGON2_VERSION) throw new TypeError('unsupported argon2 version');
  if (!within(memory, LIMITS.memory) || !within(passes, LIMITS.passes) || !within(parallelism, LIMITS.parallelism)
    || memory < 8 * parallelism) {
    throw new TypeError('argon2 parameters out of bounds');
  }
  if (!salt || !within(salt.length, LIMITS.salt) || !hash || !within(hash.length, LIMITS.hash)) {
    throw new TypeError('argon2 salt or hash has a bad length');
  }
  return { algorithm: 'argon2id', version, memory, passes, parallelism, salt, hash };
}
