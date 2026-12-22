// Second-factor routes (user-management spec §10.3, §10.4, §12.1):
//   POST   /api/auth/mfa {code} | {recoveryCode} | {webauthn}   with the mfa cookie -> {next: 'done'} + session
//          401 MFA_EXPIRED (no live challenge: sign in again) | 401 INVALID_CODE | 401 INVALID_RECOVERY_CODE
//          | 429 RATE_LIMITED
//   POST   /api/me/mfa/totp          -> {uri, secret}       step-up, or the limited session of 'mfa_setup'
//   POST   /api/me/mfa/totp/confirm {code} -> {recoveryCodes}; with the limited session this finishes the
//          sign-in: the session becomes a full one (new token, amr pwd+otp) and GET /api/me then answers
//   DELETE /api/me/mfa/totp          -> {removed: true}     step-up; 409 MFA_REQUIRED when an org requires 2FA
//   POST   /api/me/recovery-codes    -> {recoveryCodes}     step-up; the old codes stop working
// The TOTP routes are PUBLIC in their declaration because the limited (setup) session is not "signed in";
// each checks its caller itself (callerOf): a signed-in user with a fresh sign-in, or that setup session.
import { z } from 'zod';
import { fail, ok } from './http-utils.js';
import { PUBLIC, PUBLIC_SELF } from './access-constants.js';
import { setCookies } from '../identity/cookies.js';
import { MfaError } from '../identity/mfa.js';
import { isFreshAuth } from '../policy/platform.js';
import { parseBody, rateLimited, requireOrigin, userAgentOf } from './auth-http.js';
import { startSession } from './auth-routes.js';

const Code = z.string().max(32);
const MfaBody = z.union([
  z.object({ code: Code }).strict(),
  z.object({ recoveryCode: Code }).strict(),
  z.object({ webauthn: z.record(z.string(), z.unknown()) }).strict(),
]);
const ConfirmBody = z.object({ code: Code }).strict();
const Empty = z.object({}).strict();

const ANSWERS = Object.freeze({
  MFA_EXPIRED: [401, 'This sign-in has expired. Sign in again.'],
  INVALID_CODE: [401, "That code didn't work. Check your authenticator app and try again."],
  INVALID_RECOVERY_CODE: [401, "That recovery code didn't work. Each code works once."],
  NO_SETUP: [409, 'Start setting up two-step sign-in again.'],
  ALREADY_SET_UP: [409, 'Two-step sign-in is already on. Remove it first to set it up again.'],
  MFA_REQUIRED: [409, 'An organisation you belong to, or your staff role, requires two-step sign-in, so it stays on.'],
});

/** Answers an MfaError; rethrows anything else. */
function sendMfaError(res, err) {
  if (!(err instanceof MfaError)) throw err;
  if (err.code === 'RATE_LIMITED') return rateLimited(res, err.retryAfter);
  const [status, text] = ANSWERS[err.code];
  return fail(res, status, text, { code: err.code });
}

/**
 * Who may manage TOTP on this request: a user who signed in (or stepped up) in the last 10 minutes, or a
 * limited setup session (setupOk). Answers 401 and returns null otherwise.
 */
function callerOf(context, res, { setupOk }) {
  const p = context.principal;
  if (setupOk && p.kind === 'setup') return { userId: p.userId, sessionId: p.sessionId, setup: true };
  if (p.kind !== 'user' || typeof p.userId !== 'string') {
    fail(res, 401, 'Sign in to continue.', { code: 'UNAUTHENTICATED' });
    return null;
  }
  if (!isFreshAuth(p, context.now)) {
    fail(res, 401, "Confirm it's you to continue.", { code: 'STEP_UP_REQUIRED' });
    return null;
  }
  return { userId: p.userId, sessionId: p.sessionId, setup: false };
}

/**
 * @typedef {{ mfa: ReturnType<typeof import('../identity/mfa.js').createMfa>,
 *   sessions: ReturnType<typeof import('../identity/sessions.js').createSessions>,
 *   cookies: ReturnType<typeof import('../identity/cookies.js').createCookieJar>,
 *   passkeyMfa?: ((input: { mfaToken: string|null, webauthn: object, ip: string, userAgent: string }) =>
 *     Promise<{ token: string, session: import('../identity/sessions.js').Session }>)|null,
 *   now?: () => number }} MfaRouteDeps  passkeyMfa: identity lane B's passkey answer to a pending sign-in
 */

/** @param {MfaRouteDeps} deps */
function completeHandler({ mfa, cookies, passkeyMfa = null, now = Date.now }) {
  return async ({ req, res, context }) => {
    if (!requireOrigin(req, res)) return;
    const body = await parseBody(req, res, MfaBody);
    if (!body) return;
    const input = { mfaToken: cookies.mfaToken(req), ip: context.ip, userAgent: userAgentOf(req) };
    try {
      if ('webauthn' in body && !passkeyMfa) return fail(res, 400, 'Passkeys are not available here.', { code: 'PASSKEY_FAILED' });
      const made = 'webauthn' in body ? await passkeyMfa({ ...input, webauthn: body.webauthn }) : await mfa.completeSignIn({ ...input, ...body });
      startSession(res, cookies, made, now());
      return ok(res, { next: 'done' });
    } catch (err) {
      if (err instanceof MfaError && err.code === 'MFA_EXPIRED') setCookies(res, cookies.clearMfa());
      return sendMfaError(res, err);
    }
  };
}

/** @param {MfaRouteDeps} deps */
function totpHandlers({ mfa, sessions, cookies, now = Date.now }) {
  const start = async ({ req, res, context }) => {
    if (!(await parseBody(req, res, Empty))) return;
    const who = callerOf(context, res, { setupOk: true });
    if (!who) return;
    try { return ok(res, await mfa.startTotp(who.userId)); } catch (err) { return sendMfaError(res, err); }
  };
  const confirm = async ({ req, res, context }) => {
    const body = await parseBody(req, res, ConfirmBody);
    if (!body) return;
    const who = callerOf(context, res, { setupOk: true });
    if (!who) return;
    try {
      const recoveryCodes = await mfa.confirmTotp(who.userId, body.code, { keepSessionId: who.sessionId });
      // 2FA completion rotates the session id (V3.2.1); a setup session becomes a full one.
      const rotated = await sessions.rotate(who.sessionId, { amr: ['pwd', 'otp'], authAt: true, ...(who.setup ? { kind: 'user' } : {}) });
      if (rotated) startSession(res, cookies, rotated, now());
      return ok(res, { recoveryCodes });
    } catch (err) { return sendMfaError(res, err); }
  };
  const remove = async ({ res, context }) => {
    const who = callerOf(context, res, { setupOk: false });
    if (!who) return;
    try {
      await mfa.removeTotp(who.userId, { keepSessionId: who.sessionId });
      return ok(res, { removed: true });
    } catch (err) { return sendMfaError(res, err); }
  };
  const regenerate = async ({ req, res, context }) => {
    if (!(await parseBody(req, res, Empty))) return;
    const who = callerOf(context, res, { setupOk: false });
    if (!who) return;
    try { return ok(res, { recoveryCodes: await mfa.regenerateRecoveryCodes(who.userId) }); } catch (err) { return sendMfaError(res, err); }
  };
  return { start, confirm, remove, regenerate };
}

/**
 * @param {MfaRouteDeps} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function authMfaRoutes(deps) {
  const totp = totpHandlers(deps);
  return [
    { method: 'POST', pattern: /^\/api\/auth\/mfa$/, access: PUBLIC, handler: completeHandler(deps) },
    { method: 'POST', pattern: /^\/api\/me\/mfa\/totp$/, access: PUBLIC_SELF, handler: totp.start },
    { method: 'POST', pattern: /^\/api\/me\/mfa\/totp\/confirm$/, access: PUBLIC_SELF, handler: totp.confirm },
    { method: 'DELETE', pattern: /^\/api\/me\/mfa\/totp$/, access: PUBLIC_SELF, handler: totp.remove },
    { method: 'POST', pattern: /^\/api\/me\/recovery-codes$/, access: { ...PUBLIC_SELF, audit: 'account.recovery_codes' }, handler: totp.regenerate },
  ];
}
