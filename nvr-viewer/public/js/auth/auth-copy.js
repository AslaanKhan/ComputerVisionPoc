/**
 * What the sign-in pages say when something goes wrong, in plain words. The words never say
 * which part was wrong or whether an email has an account (spec §10.3). Pure, for tests.
 */

export const FORGOT_SENT = 'If that email has an account, we\'ve sent a link to reset the password. It works for 30 minutes. If nothing arrives, ask your admin for a reset link.';
export const LINK_PROBLEM = 'This link has expired or was already used. Ask for a new one.';
export const CHALLENGE_EXPIRED = 'That took too long, or there were too many tries. Sign in again.';
const SSO_REQUIRED = 'Your organisation signs you in with Google or Microsoft. Use that button below.';
/** Codes that mean the link itself is no good; any other refusal on a link page is shown in its own words. */
const LINK_CODES = new Set(['TOKEN_INVALID', 'TOKEN_EXPIRED', 'NOT_FOUND']);
/** The `sso=` the server's OIDC callback sends back to the sign-in page (auth-oidc-routes.js). */
const SSO_WORDS = Object.freeze({
  not_linked: 'No account here uses that sign-in yet. Sign in with your email and password, then link it from your account page.',
  failed: 'Signing in with Google or Microsoft didn\'t work. Try again, or use your email and password.',
  rate_limited: 'Too many tries. Wait a few minutes, then try again.',
  not_set_up: 'Signing in with Google or Microsoft isn\'t set up here yet. Use your email and password.',
});
/** @param {string} sso @returns {string} '' when there is nothing to say */
export const ssoMessage = (sso) => SSO_WORDS[sso] ?? '';

const BY_CODE = Object.freeze({
  INVALID_CREDENTIALS: 'That email and password don\'t match. Check them and try again.',
  INVALID_CODE: 'That code didn\'t work. Use the newest code from your app, and check the time on your phone is right.',
  INVALID_RECOVERY_CODE: 'That recovery code didn\'t work. Each code works once.',
  MFA_EXPIRED: CHALLENGE_EXPIRED,
  TOKEN_INVALID: LINK_PROBLEM,
  TOKEN_EXPIRED: LINK_PROBLEM,
  OFFLINE: 'This app\'s server isn\'t responding. Check your connection, then try again.',
  PASSKEY_FAILED: 'Your passkey didn\'t work here. Try again, or sign in with your password.',
  SSO_REQUIRED,
  // Removing the authenticator app or a passkey that is the last way left to do two-step sign-in.
  MFA_REQUIRED: 'An organisation you belong to, or your staff role, requires two-step sign-in. Keep at least one way to do it: add another passkey or an authenticator app first.',
});

/** "2 minutes", "1 minute", "30 seconds". @param {number} seconds */
export function waitText(seconds) {
  if (seconds < 60) return `${seconds} seconds`;
  const minutes = Math.ceil(seconds / 60);
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}

/**
 * @param {unknown} err  an error from api.js (code, status, retryAfter)
 * @param {'sign-in'|'code'|'recovery'|'link'|'form'} [where]  what the person was doing
 * @returns {string}
 */
export function authErrorMessage(err, where = 'form') {
  const e = /** @type {{ code?: string, status?: number, retryAfter?: number, message?: string }} */ (err ?? {});
  if (e.status === 429) {
    return e.retryAfter
      ? `Too many tries. Wait ${waitText(e.retryAfter)}, then try again.`
      : 'Too many tries. Wait a few minutes, then try again.';
  }
  // The server answers a wrong recovery code with INVALID_CODE, the same as a wrong app code.
  if (where === 'recovery' && (e.code === 'INVALID_CODE' || e.code === 'INVALID_RECOVERY_CODE' || e.status === 401)) return BY_CODE.INVALID_RECOVERY_CODE;
  if (e.code && BY_CODE[e.code]) return BY_CODE[e.code];
  // A refused new password on a link page (reset, setup, invite) is the server's own words, not a bad link.
  if (e.code === 'VALIDATION' && e.message) return e.message;
  if (where === 'sign-in' && e.status === 401) return BY_CODE.INVALID_CREDENTIALS;
  if (where === 'code' && e.status === 401) return BY_CODE.INVALID_CODE;
  // A refused new password (WEAK_PASSWORD, VALIDATION) is not a bad link: say what the server said.
  if (where === 'link' && e.code && !LINK_CODES.has(e.code) && e.message && e.status !== 410) return e.message;
  if (where === 'link' && (e.status === 400 || e.status === 404 || e.status === 410)) return LINK_PROBLEM;
  return e.message || 'Something went wrong. Try again.';
}
