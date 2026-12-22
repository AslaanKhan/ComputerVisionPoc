// The sign-in mode and its startup checks (user-management spec §2.2, §15.3).
//   NVR_APP_AUTH=off (default): no sign-in; every request is the legacy local admin. Refused when the app
//     listens beyond this computer (NVR_APP_HOST not loopback) and no trusted proxy is in front
//     (NVR_APP_TRUST_PROXY=1), so a misconfigured deploy fails closed. NVR_APP_ALLOW_OPEN_NO_AUTH=1
//     overrides that, for a deploy that is guarded some other way (Caddy Basic Auth without the proxy
//     secret, as the VM was before milestone M2).
//   NVR_APP_AUTH=required: sign-in for everything; needs NVR_APP_STORAGE=postgres and NVR_APP_PUBLIC_URL.
//   NVR_APP_PASSKEY_REQUIRED_STEPUP=1: the passkey-only actions (kill switches, staff changes, break-glass)
//     need a passkey step-up. Off by default until a domain exists (WebAuthn cannot run on a bare IP);
//     while off, a TOTP step-up is accepted for them instead (policy ctx.totpForPasskey).

const LOOPBACK_RE = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|localhost)$/i;

/**
 * @typedef {Readonly<{ mode: 'off'|'required', totpForPasskey: boolean, warnings: readonly string[] }>} AuthMode
 */

/** Thrown when the settings must not start the app. The message says what to change. */
export class AuthModeError extends Error {
  /** @param {string} message */
  constructor(message) { super(message); this.name = 'AuthModeError'; }
}

const isOn = (v) => String(v ?? '').trim() === '1';

/**
 * @param {Record<string, string|undefined>} env
 * @returns {AuthMode}
 * @throws {AuthModeError}
 */
export function readAuthMode(env) {
  const mode = (env.NVR_APP_AUTH ?? 'off').trim() || 'off';
  if (mode !== 'off' && mode !== 'required') throw new AuthModeError('NVR_APP_AUTH must be "off" or "required".');
  const totpForPasskey = !isOn(env.NVR_APP_PASSKEY_REQUIRED_STEPUP);
  const host = (env.NVR_APP_HOST || '127.0.0.1').trim().replace(/^\[|\]$/g, '');
  const trustProxy = isOn(env.NVR_APP_TRUST_PROXY);
  if (mode === 'required') {
    if ((env.NVR_APP_STORAGE ?? 'json').trim() !== 'postgres') {
      throw new AuthModeError('NVR_APP_AUTH=required needs NVR_APP_STORAGE=postgres: accounts live in the database.');
    }
    if (!(env.NVR_APP_PUBLIC_URL ?? '').trim()) {
      throw new AuthModeError('NVR_APP_AUTH=required needs NVR_APP_PUBLIC_URL (the address people open, e.g. https://203.0.113.5/nvr).');
    }
    if (!LOOPBACK_RE.test(host) && !trustProxy) {
      throw new AuthModeError('NVR_APP_AUTH=required on a network address needs NVR_APP_TRUST_PROXY=1 and the proxy secret.');
    }
    return Object.freeze({ mode, totpForPasskey, warnings: Object.freeze([]) });
  }
  if (LOOPBACK_RE.test(host) || trustProxy) return Object.freeze({ mode, totpForPasskey, warnings: Object.freeze([]) });
  if (!isOn(env.NVR_APP_ALLOW_OPEN_NO_AUTH)) {
    throw new AuthModeError(`Sign-in is off (NVR_APP_AUTH=off) and the app listens on ${host}, beyond this computer, with no trusted proxy in front. `
      + 'Set NVR_APP_TRUST_PROXY=1 with the proxy secret, or NVR_APP_AUTH=required, or (only behind another guard such as Basic Auth) NVR_APP_ALLOW_OPEN_NO_AUTH=1.');
  }
  return Object.freeze({
    mode, totpForPasskey,
    warnings: Object.freeze([`Sign-in is off and the app listens on ${host}: NVR_APP_ALLOW_OPEN_NO_AUTH=1 says another guard is in front.`]),
  });
}
