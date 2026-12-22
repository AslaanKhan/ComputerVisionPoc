// An org's "everyone must use 2FA" (security.require2fa, spec §10.3), enforced on every request (security
// review): sign-in checks it too, but an org can turn it on after a session began, someone can join it while
// signed in (an invitation), and someone it shares with ("Shared with me", X-Nvr-Org) never signed in
// through it. A session counts as two-factor when its amr has otp, webauthn or recovery (hasSecondFactor).
//   - 'setup':  a member without it: the request is treated as the limited setup session (only TOTP setup;
//               confirming it makes the session a full one). The page's 401 sends them to sign-in, which
//               offers the setup.
//   - 'refuse': anyone else acting there (a share): the org's permissions answer 403 MFA_SETUP_REQUIRED.
// API keys and guest links are not sessions of a person and are left to their own rules; support sessions
// have the staff rule (platformCan and supportSessionFor ask for a second factor).
import { hasSecondFactor } from '../policy/platform.js';

/** The plain words of the refusal. */
export const MFA_SETUP_REQUIRED_TEXT = 'This organisation requires two-step sign-in. Turn it on in your account, then try again.';

/**
 * @param {{ kind: string, userId?: string, amr?: readonly string[], support?: unknown }|null|undefined} principal
 * @param {{ org?: { security?: Record<string, unknown> }, membership?: { userId: string, status: string }|null }|null} snap
 * @returns {'setup'|'refuse'|null}
 */
export function twoFactorGate(principal, snap) {
  if (principal?.kind !== 'user' || principal.support || !snap) return null;
  if (snap.org?.security?.require2fa !== true || hasSecondFactor(principal.amr)) return null;
  const m = snap.membership;
  return m?.status === 'active' && m.userId === principal.userId ? 'setup' : 'refuse';
}
