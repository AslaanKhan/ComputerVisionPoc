/**
 * The sign-in and account calls of the management API (spec §12.1). The sign-in pages' calls are
 * sent with { handle: false }: their 401s are answers to show, not a reason to leave the page.
 * The account page's calls go through the app's normal handling, so a sensitive change asks for
 * the password again (STEP_UP_REQUIRED) and is then retried.
 */
import { request as defaultRequest } from '../api.js';

const PUBLIC = Object.freeze({ handle: false });
const enc = encodeURIComponent;

/**
 * @param {(method: string, url: string, body?: unknown, opts?: { handle?: boolean }) => Promise<any>} request
 */
export function createAuthApi(request) {
  return Object.freeze({
    // Who is here (401 UNAUTHENTICATED when signed out), and what this server offers.
    me: () => request('GET', 'api/me', undefined, PUBLIC),
    /** The desktop app answers this signed out as well; a server says 401. */
    status: () => request('GET', 'api/status', undefined, PUBLIC),
    /** { passkeys: boolean }: whether passkeys work on this server (they need a domain). */
    methods: () => request('GET', 'api/auth/methods', undefined, PUBLIC),
    /** { providers: ['google', …] }: the Google / Microsoft sign-ins set up here (empty when off). */
    oidc: () => request('GET', 'api/auth/oidc', undefined, PUBLIC),

    signIn: (email, password) => request('POST', 'api/auth/sign-in', { email, password }, PUBLIC),
    /** body: { code } | { recoveryCode } | { webauthn } */
    mfa: (body) => request('POST', 'api/auth/mfa', body, PUBLIC),
    passkeyOptions: () => request('POST', 'api/auth/passkey/options', {}, PUBLIC),
    passkeyVerify: (webauthn) => request('POST', 'api/auth/passkey/verify', { webauthn }, PUBLIC),
    /** body: { password?, code?, webauthn? } -> { authAt } */
    stepUp: (body) => request('POST', 'api/auth/step-up', body, PUBLIC),
    forgot: (email) => request('POST', 'api/auth/forgot', { email }, PUBLIC),
    reset: (token, password) => request('POST', 'api/auth/reset', { token, password }, PUBLIC),
    verifyEmail: (token) => request('POST', 'api/auth/verify-email', { token }, PUBLIC),
    /** Who a setup link is for: {email, name}; 404 TOKEN_INVALID once it is used or has expired. */
    peekSetup: (token) => request('GET', `api/setup/${enc(token)}`, undefined, PUBLIC),
    setup: (token, body) => request('POST', `api/setup/${enc(token)}`, body, PUBLIC),
    signOut: () => request('POST', 'api/auth/sign-out', {}, PUBLIC),
    /** An invitation's details (§12.9). @param {string} token */
    invitation: (token) => request('GET', `api/invitations/${enc(token)}`, undefined, PUBLIC),
    /** Joins: {} when signed in with the invited email, else { displayName, password } for a new account. */
    acceptInvitation: (token, body) => request('POST', `api/invitations/${enc(token)}/accept`, body, PUBLIC),

    // The account page (signed in).
    updateMe: (patch) => request('PATCH', 'api/me', patch),
    changePassword: (current, next) => request('POST', 'api/me/password', { current, next }),
    changeEmail: (newEmail) => request('POST', 'api/me/email', { newEmail }),
    sessions: () => request('GET', 'api/me/sessions'),
    revokeSession: (id) => request('DELETE', `api/me/sessions/${enc(id)}`),
    revokeAll: () => request('POST', 'api/me/sessions/revoke-all', {}),
    totpStart: () => request('POST', 'api/me/mfa/totp', {}),
    totpConfirm: (code) => request('POST', 'api/me/mfa/totp/confirm', { code }),
    totpRemove: () => request('DELETE', 'api/me/mfa/totp'),
    newRecoveryCodes: () => request('POST', 'api/me/recovery-codes', {}),
    passkeys: () => request('GET', 'api/me/passkeys'),
    passkeyRegisterOptions: () => request('POST', 'api/me/passkeys/options', {}),
    passkeyRegister: (webauthn, name) => request('POST', 'api/me/passkeys', { webauthn, name }),
    renamePasskey: (id, name) => request('PATCH', `api/me/passkeys/${enc(id)}`, { name }),
    deletePasskey: (id) => request('DELETE', `api/me/passkeys/${enc(id)}`),
    /** { items: [{ provider, email, linkedAt }] }: the Google / Microsoft sign-ins linked to me. */
    linkedSignIns: () => request('GET', 'api/me/oidc'),
    unlinkSignIn: (provider) => request('DELETE', `api/me/oidc/${enc(provider)}`),
  });
}

export const authApi = createAuthApi(defaultRequest);
