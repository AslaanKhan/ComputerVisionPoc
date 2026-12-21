import { createHash, randomBytes } from 'node:crypto';

/** @typedef {{ realm: string, nonce: string, qop: string, opaque: string, algorithm: string, stale: boolean }} DigestChallenge */

const HASH_BY_ALGORITHM = Object.freeze({ 'MD5': 'md5', 'SHA-256': 'sha256' });
const ALGORITHM_PREFERENCE = Object.freeze(['SHA-256', 'MD5']);
const PARAM_RE = /(\w+)=(?:"([^"]*)"|([^\s,]*))/g;

/**
 * Parses one `WWW-Authenticate: Digest ...` header value.
 * @param {string} value
 * @returns {DigestChallenge | null}
 */
export function parseChallenge(value) {
  if (typeof value !== 'string' || !/^Digest\s/i.test(value)) return null;
  const params = Object.fromEntries(
    [...value.slice(7).matchAll(PARAM_RE)].map(([, key, quoted, bare]) => [key.toLowerCase(), quoted ?? bare]),
  );
  if (!params.realm || !params.nonce) return null;
  return Object.freeze({
    realm: params.realm,
    nonce: params.nonce,
    qop: params.qop ?? '',
    opaque: params.opaque ?? '',
    algorithm: (params.algorithm || 'MD5').toUpperCase(),
    stale: String(params.stale).toLowerCase() === 'true',
  });
}

/**
 * Picks the strongest challenge this client supports.
 * @param {DigestChallenge[]} challenges
 * @returns {DigestChallenge | null}
 */
export function pickChallenge(challenges) {
  for (const algorithm of ALGORITHM_PREFERENCE) {
    const match = challenges.find((c) => c.algorithm === algorithm);
    if (match) return match;
  }
  return null;
}

/**
 * Collects every value of a header from Node's rawHeaders list. Needed because Node
 * joins repeated WWW-Authenticate headers into one unparseable string.
 * @param {string[]} rawHeaders
 * @param {string} name
 * @returns {string[]}
 */
export function headerValues(rawHeaders = [], name) {
  const wanted = name.toLowerCase();
  const values = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() === wanted) values.push(rawHeaders[i + 1]);
  }
  return values;
}

/** @returns {string} a random client nonce */
export function newCnonce() {
  return randomBytes(8).toString('hex');
}

/**
 * Builds the Authorization header for RFC 7616 digest authentication.
 * @param {{ username: string, password: string, method: string, uri: string,
 *           challenge: DigestChallenge, nc: number, cnonce: string }} input
 * @returns {string}
 */
export function buildAuthorization({ username, password, method, uri, challenge, nc, cnonce }) {
  const hashName = HASH_BY_ALGORITHM[challenge.algorithm];
  if (!hashName) throw new Error(`Unsupported digest algorithm: ${challenge.algorithm}`);
  const hash = (text) => createHash(hashName).update(text).digest('hex');

  const ha1 = hash(`${username}:${challenge.realm}:${password}`);
  const ha2 = hash(`${method}:${uri}`);
  const qop = challenge.qop.split(',').map((q) => q.trim()).includes('auth') ? 'auth' : '';
  const ncHex = nc.toString(16).padStart(8, '0');
  const response = qop
    ? hash(`${ha1}:${challenge.nonce}:${ncHex}:${cnonce}:${qop}:${ha2}`)
    : hash(`${ha1}:${challenge.nonce}:${ha2}`);

  const parts = [
    `username="${username}"`,
    `realm="${challenge.realm}"`,
    `nonce="${challenge.nonce}"`,
    `uri="${uri}"`,
    `algorithm=${challenge.algorithm}`,
    `response="${response}"`,
    ...(challenge.opaque ? [`opaque="${challenge.opaque}"`] : []),
    ...(qop ? [`qop=${qop}`, `nc=${ncHex}`, `cnonce="${cnonce}"`] : []),
  ];
  return `Digest ${parts.join(', ')}`;
}
