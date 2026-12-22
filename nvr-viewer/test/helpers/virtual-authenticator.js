// A software WebAuthn authenticator for tests, like the browser's virtual authenticator (CDP
// WebAuthn.addVirtualAuthenticator, ctap2, internal, resident keys, user verification): an ES256 key
// per credential, "none" attestation, and the JSON a browser's PublicKeyCredential.toJSON() gives
// (RegistrationResponseJSON / AuthenticationResponseJSON), so the server is tested on real formats.
// Options let a test break one thing at a time (origin, RP ID, user verification, counter, signature).
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';

const b64u = (bytes) => Buffer.from(bytes).toString('base64url');
const sha256 = (data) => createHash('sha256').update(data).digest();
const FLAG = Object.freeze({ UP: 0x01, UV: 0x04, BE: 0x08, BS: 0x10, AT: 0x40 });
const AAGUID = Buffer.alloc(16);

/**
 * @param {{ rpId: string, origin: string, userVerification?: boolean, backedUp?: boolean, syncedCounter?: boolean }} opts
 *   syncedCounter: always report counter 0, as synced passkeys do
 */
export function createVirtualAuthenticator({ rpId, origin, userVerification = true, backedUp = false, syncedCounter = false }) {
  /** @type {Map<string, { key: import('node:crypto').KeyObject, cose: Uint8Array, userHandle: string, counter: number }>} */
  const creds = new Map();

  const authData = ({ counter, attested = null, rp = rpId, uv = userVerification }) => {
    const flags = FLAG.UP | (uv ? FLAG.UV : 0) | (backedUp ? FLAG.BE | FLAG.BS : 0) | (attested ? FLAG.AT : 0);
    const head = Buffer.alloc(37);
    sha256(rp).copy(head, 0);
    head[32] = flags;
    head.writeUInt32BE(counter, 33);
    if (!attested) return head;
    const len = Buffer.alloc(2);
    len.writeUInt16BE(attested.id.length);
    return Buffer.concat([head, AAGUID, len, attested.id, Buffer.from(attested.cose)]);
  };

  const clientData = (type, challenge, o = origin) => Buffer.from(JSON.stringify({ type, challenge, origin: o, crossOrigin: false }));

  /**
   * navigator.credentials.create(): a new resident credential for the options' user.
   * @param {{ challenge: string, user: { id: string } }} options PublicKeyCredentialCreationOptionsJSON
   * @param {{ origin?: string, rpId?: string, uv?: boolean }} [tamper]
   */
  const create = (options, tamper = {}) => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const cose = isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1],
      [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
    const id = randomBytes(16);
    creds.set(b64u(id), { key: privateKey, cose, userHandle: options.user.id, counter: 0 });
    const data = authData({ counter: 0, attested: { id, cose }, rp: tamper.rpId ?? rpId, uv: tamper.uv ?? userVerification });
    const attestationObject = isoCBOR.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', new Uint8Array(data)]]));
    return {
      id: b64u(id), rawId: b64u(id), type: 'public-key', authenticatorAttachment: 'platform', clientExtensionResults: {},
      response: {
        clientDataJSON: b64u(clientData('webauthn.create', options.challenge, tamper.origin)),
        attestationObject: b64u(attestationObject), transports: ['internal', 'hybrid'],
      },
    };
  };

  /**
   * navigator.credentials.get(): an assertion with the given (or the only) credential.
   * @param {{ challenge: string }} options PublicKeyCredentialRequestOptionsJSON
   * @param {{ credentialId?: string, origin?: string, rpId?: string, uv?: boolean, counter?: number,
   *   userHandle?: string, badSignature?: boolean, type?: string }} [tamper]
   */
  const get = (options, tamper = {}) => {
    const credentialId = tamper.credentialId ?? [...creds.keys()].at(-1);
    const cred = creds.get(credentialId);
    if (!cred) throw new Error('the virtual authenticator has no such credential');
    if (!syncedCounter) cred.counter += 1;
    const counter = tamper.counter ?? (syncedCounter ? 0 : cred.counter);
    const data = authData({ counter, rp: tamper.rpId ?? rpId, uv: tamper.uv ?? userVerification });
    const client = clientData(tamper.type ?? 'webauthn.get', options.challenge, tamper.origin);
    const signature = sign('sha256', Buffer.concat([data, sha256(client)]), cred.key);
    if (tamper.badSignature) signature[signature.length - 1] ^= 0xff;
    return {
      id: credentialId, rawId: credentialId, type: 'public-key', authenticatorAttachment: 'platform', clientExtensionResults: {},
      response: {
        clientDataJSON: b64u(client), authenticatorData: b64u(data), signature: b64u(signature),
        userHandle: tamper.userHandle ?? cred.userHandle,
      },
    };
  };

  return Object.freeze({ create, get, ids: () => [...creds.keys()] });
}
