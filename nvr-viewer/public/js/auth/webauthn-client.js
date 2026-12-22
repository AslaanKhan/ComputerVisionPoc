/**
 * Passkeys in the browser (WebAuthn): turns the server's JSON options into what
 * navigator.credentials wants, and the browser's answer back into JSON for the server
 * (the format @simplewebauthn/server reads). Passkeys need a real domain, so the pages show them
 * only when the server says they are available AND this browser can use them.
 */

/** @param {string} text base64url @returns {ArrayBuffer} */
export function b64urlToBytes(text) {
  const b64 = String(text).replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

/** @param {ArrayBuffer|ArrayBufferView|null|undefined} data @returns {string|undefined} base64url */
export function bytesToB64url(data) {
  if (!data) return undefined;
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  let binary = '';
  bytes.forEach((b) => { binary += String.fromCharCode(b); });
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const withIds = (list) => (list ?? []).map((c) => ({ ...c, id: b64urlToBytes(c.id) }));

/** Sign-in options from the server. @param {object} json */
export function requestOptionsFromJSON(json) {
  return { ...json, challenge: b64urlToBytes(json.challenge), allowCredentials: withIds(json.allowCredentials) };
}

/** Register options from the server. @param {object} json */
export function creationOptionsFromJSON(json) {
  return {
    ...json,
    challenge: b64urlToBytes(json.challenge),
    user: { ...json.user, id: b64urlToBytes(json.user.id) },
    excludeCredentials: withIds(json.excludeCredentials),
  };
}

/**
 * The browser's answer as JSON (AuthenticationResponseJSON or RegistrationResponseJSON).
 * @param {any} cred a PublicKeyCredential
 */
export function credentialToJSON(cred) {
  if (typeof cred?.toJSON === 'function') return cred.toJSON();
  const r = cred.response;
  const response = r.attestationObject
    ? { clientDataJSON: bytesToB64url(r.clientDataJSON), attestationObject: bytesToB64url(r.attestationObject), transports: r.getTransports?.() ?? [] }
    : {
      clientDataJSON: bytesToB64url(r.clientDataJSON), authenticatorData: bytesToB64url(r.authenticatorData),
      signature: bytesToB64url(r.signature), userHandle: bytesToB64url(r.userHandle),
    };
  return {
    id: cred.id, rawId: bytesToB64url(cred.rawId), type: cred.type, response,
    authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
    clientExtensionResults: cred.getClientExtensionResults?.() ?? {},
  };
}

/** Whether this browser can use passkeys at all (a secure page and the WebAuthn API). */
export function browserHasPasskeys(win = globalThis) {
  return Boolean(win.isSecureContext && win.PublicKeyCredential && win.navigator?.credentials?.get);
}

/**
 * Asks the browser for a passkey to sign in with.
 * @param {object} optionsJSON @param {CredentialsContainer} [credentials]
 */
export async function getPasskey(optionsJSON, credentials = globalThis.navigator?.credentials) {
  const cred = await credentials.get({ publicKey: requestOptionsFromJSON(optionsJSON) });
  if (!cred) throw Object.assign(new Error('No passkey was chosen.'), { code: 'PASSKEY_FAILED' });
  return credentialToJSON(cred);
}

/**
 * Asks the browser to make a new passkey for this account.
 * @param {object} optionsJSON @param {CredentialsContainer} [credentials]
 */
export async function createPasskey(optionsJSON, credentials = globalThis.navigator?.credentials) {
  const cred = await credentials.create({ publicKey: creationOptionsFromJSON(optionsJSON) });
  if (!cred) throw Object.assign(new Error('No passkey was made.'), { code: 'PASSKEY_FAILED' });
  return credentialToJSON(cred);
}

/**
 * Whether to offer passkeys: the server says they work (it has a domain) and this browser can.
 * @param {{ methods: () => Promise<{ passkeys?: boolean }> }} authApi
 */
export async function passkeysOffered(authApi, win = globalThis) {
  if (!browserHasPasskeys(win)) return false;
  try {
    return (await authApi.methods())?.passkeys === true;
  } catch {
    return false;
  }
}
