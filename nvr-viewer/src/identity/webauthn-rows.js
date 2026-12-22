// Small pure helpers of webauthn.js: the passkey list item, the challenge inside a browser's answer,
// and bytea as a plain Uint8Array.

/**
 * A passkey as the account page lists it (never the key or the credential id).
 * @param {Record<string, any>} r
 * @returns {Readonly<{ id: string, name: string, createdAt: string, lastUsedAt: string|null, deviceType: string, backedUp: boolean }>}
 */
export const mapRow = (r) => Object.freeze({
  id: r.id,
  name: r.name,
  createdAt: new Date(r.created_at).toISOString(),
  lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
  deviceType: r.device_type,
  backedUp: r.backed_up === true,
});

/**
 * The challenge a browser's answer claims to sign (to find its row before checking anything else), or
 * null when the answer is not of the expected shape or type.
 * @param {any} response RegistrationResponseJSON | AuthenticationResponseJSON
 * @param {'webauthn.create'|'webauthn.get'} type
 * @returns {string|null}
 */
export function challengeOf(response, type) {
  const raw = response?.response?.clientDataJSON;
  if (typeof raw !== 'string' || raw.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const data = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    return data?.type === type && typeof data.challenge === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(data.challenge)
      ? data.challenge : null;
  } catch {
    return null;
  }
}

/** @param {Uint8Array|Buffer} value @returns {Uint8Array} */
export const toBytes = (value) => new Uint8Array(value.buffer ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) : value);
