// CP Plus / Dahua private protocol on the SDK port (default 25001): the wire primitives.
// Login is a plaintext 32-byte "ae" preamble, then TLS 1.2, then a binary realm/credential
// exchange, then JSON-RPC in "f6" frames. Reverse-engineered from our own device; see
// investigation/protocol.md. Pure functions only — no I/O here.
import { createHash } from 'node:crypto';

/** Plaintext login-init sent before TLS. Flips the SDK port into its TLS login mode. */
export const PREAMBLE = Buffer.from(
  'ae07006000000000000000000000000000000000000000000402000100002b00', 'hex');

export const HEADER_SIZE = 32;
const AE_CMD = Buffer.from([0xae, 0x05, 0x00, 0x60]);
const REALM_TAIL = Buffer.from([0x05, 0x02, 0x00, 0x01, 0x00, 0x00, 0x2b, 0x00]);
const LOGIN_TAIL = Buffer.from([0x05, 0x02, 0x00, 0x08, 0x00, 0x00, 0x2b, 0x00]);
const RPC_MAGIC = 0xf6;
const GEN1_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** Login response header bytes 8-9 that mean success. */
const OK_ERRORCODE = Buffer.from([0x00, 0x08]);

const md5 = (buf) => createHash('md5').update(buf).digest();
const md5Hex = (str) => md5(Buffer.from(str, 'latin1')).toString('hex').toUpperCase();

/**
 * Dahua "gen1" password hash: MD5 of the password, then each of the 8 byte-pairs summed
 * mod 62 and mapped through [0-9A-Za-z] — an 8-character string.
 * @param {string} password @returns {string}
 */
export function gen1Hash(password) {
  const d = md5(Buffer.from(password, 'latin1'));
  let out = '';
  for (let i = 0; i < 16; i += 2) out += GEN1_ALPHABET[(d[i] + d[i + 1]) % 62];
  return out;
}

/**
 * The 64-hex credential proof sent as "<user>&&<hash>" in the login packet.
 * @param {string} user @param {string} password
 * @param {string} realm   full value after "Realm:" (includes the literal "Login to ")
 * @param {string} random  value after "Random:"
 * @returns {string}
 */
export function loginHash(user, password, realm, random) {
  const gen2 = md5Hex(`${user}:${realm}:${password}`);
  const h1 = md5Hex(`${user}:${random}:${gen2}`);
  const h2 = md5Hex(`${user}:${random}:${gen1Hash(password)}`);
  return h1 + h2;
}

/** Builds an "ae 05" binary frame. @param {Buffer} tail @param {Buffer} [body] @returns {Buffer} */
function aeFrame(tail, body = Buffer.alloc(0)) {
  const header = Buffer.alloc(HEADER_SIZE);
  AE_CMD.copy(header, 0);
  header.writeUInt32LE(body.length, 4);
  tail.copy(header, 24);
  return Buffer.concat([header, body]);
}

/** The realm/random request (no body). @returns {Buffer} */
export const realmRequest = () => aeFrame(REALM_TAIL);

/**
 * The login submit frame.
 * @param {string} user @param {string} hash  from loginHash()
 * @returns {Buffer}
 */
export const loginRequest = (user, hash) => aeFrame(LOGIN_TAIL, Buffer.from(`${user}&&${hash}`, 'latin1'));

/**
 * A JSON-RPC "f6" frame.
 * @param {number} id @param {number} session @param {object} payload  method/params/etc
 * @returns {Buffer}
 */
export function rpcFrame(id, session, payload) {
  const json = Buffer.from(JSON.stringify({ ...payload, id, session }), 'latin1');
  const header = Buffer.alloc(HEADER_SIZE);
  header[0] = RPC_MAGIC;
  header.writeUInt32LE(json.length, 4);
  header.writeUInt32LE(id >>> 0, 8);
  header.writeUInt32LE(json.length, 16);
  header.writeUInt32LE(session >>> 0, 24);
  return Buffer.concat([header, json]);
}

/**
 * Parses "Realm:...\r\nRandom:...\r\n" from a realm-response body.
 * @param {Buffer} body @returns {{ realm: string, random: string } | null}
 */
export function parseRealm(body) {
  const text = body.toString('latin1');
  const realm = text.match(/Realm:([^\r\n]+)/)?.[1];
  const random = text.match(/Random:([^\r\n]+)/)?.[1];
  return realm && random ? { realm, random } : null;
}

/** @param {Buffer} header  32-byte login response header @returns {boolean} */
export const isLoginOk = (header) => header.subarray(8, 10).equals(OK_ERRORCODE);

/** @param {Buffer} header  32-byte login response header @returns {number} session id */
export const sessionFromLogin = (header) => header.readUInt32LE(16);

/**
 * Splits a running byte buffer into whole [32-byte header + payload] frames.
 * Payload length is at header offset 4 (uint32 LE).
 * @param {Buffer} buf
 * @returns {{ frames: { header: Buffer, payload: Buffer }[], rest: Buffer }}
 */
export function readFrames(buf) {
  const frames = [];
  let offset = 0;
  while (buf.length - offset >= HEADER_SIZE) {
    const len = buf.readUInt32LE(offset + 4);
    if (buf.length - offset < HEADER_SIZE + len) break;
    frames.push({
      header: buf.subarray(offset, offset + HEADER_SIZE),
      payload: buf.subarray(offset + HEADER_SIZE, offset + HEADER_SIZE + len),
    });
    offset += HEADER_SIZE + len;
  }
  return { frames, rest: offset ? buf.subarray(offset) : buf };
}

/** How many leading bytes of the NVR's pre-TLS reply to consume (optional 6-byte ack + 32-byte header). */
export function preTlsConsumed(buf) {
  let off = 0;
  if (buf.length >= 6 && buf.subarray(0, 6).every((b) => b === 0)) off += 6;
  if (buf.length >= off + HEADER_SIZE) return off + HEADER_SIZE;
  return 0; // not enough yet
}

/** Strips a leading 6-byte all-zero ack, if present. @param {Buffer} buf @returns {Buffer} */
export function stripAck(buf) {
  return (buf.length >= 6 && buf.subarray(0, 6).every((b) => b === 0)) ? buf.subarray(6) : buf;
}

/**
 * The device registration id from an Auto Connect registration frame's payload: the longest
 * run of printable ASCII (the id, e.g. "NVR001").
 * @param {Buffer} payload @returns {string}
 */
export function parseRegistrationId(payload) {
  const runs = payload.toString('latin1').match(/[\x20-\x7e]{2,}/g) ?? [];
  return runs.sort((a, b) => b.length - a.length)[0] ?? '';
}
