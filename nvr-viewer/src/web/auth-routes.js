// Sign-in, sign-out and the sign-in methods (user-management spec §10.3, §12.1). Mounted only with
// NVR_APP_AUTH=required. Answers:
//   POST /api/auth/sign-in {email, password}
//     200 {next: 'done'}                   + the session cookie
//     200 {next: 'mfa', methods: [...]}    + the __Host-nvr_mfa cookie (5 min); then POST /api/auth/mfa
//     200 {next: 'mfa_setup'}              + a limited session cookie that may only set up TOTP
//     401 INVALID_CREDENTIALS (never says which part was wrong) | 429 RATE_LIMITED + Retry-After
//     503 PASSWORD_HASH_BUSY + Retry-After | 400 VALIDATION | 403 CROSS_ORIGIN (no Origin header)
//   POST /api/auth/sign-out -> 204, ends this session (or half-finished sign-in) and clears the cookies
//   GET  /api/auth/methods  -> {passkeys: boolean, oidc: string[]}: whether passkeys work here (they need a
//                              domain), and the sign-in providers set up (GET /api/auth/oidc gives {providers} too)
import { z } from 'zod';
import { fail, ok } from './http-utils.js';
import { PUBLIC } from './access-constants.js';
import { setCookies } from '../identity/cookies.js';
import { busyAware, cookieMaxAge, noContent, parseBody, rateLimited, requireOrigin, userAgentOf } from './auth-http.js';

/** Long enough for any real address or password; the services apply the real limits. */
const SignInBody = z.object({ email: z.string().max(320), password: z.string().max(1024) }).strict();

/**
 * @typedef {{ sessions: ReturnType<typeof import('../identity/sessions.js').createSessions>,
 *   cookies: ReturnType<typeof import('../identity/cookies.js').createCookieJar>,
 *   signIn: ReturnType<typeof import('../identity/sign-in.js').createSignIn>,
 *   passkeysOn?: () => boolean, now?: () => number }} AuthRouteDeps
 */

/**
 * Sets the session cookie for a new or rotated session, clearing a half-finished sign-in.
 * @param {import('node:http').ServerResponse} res
 * @param {AuthRouteDeps['cookies']} cookies @param {{ token: string, session: { absoluteExpiresAt: number } }} made
 * @param {number} now
 */
export function startSession(res, cookies, made, now) {
  setCookies(res, cookies.session(made.token, cookieMaxAge(made.session, now)), cookies.clearMfa());
}

/**
 * Ends the session the request came with, if any (a new sign-in never keeps an old session: fixation).
 * @param {import('node:http').IncomingMessage} req @param {AuthRouteDeps} deps @param {string} reason
 */
export async function endPresentedSession(req, { sessions, cookies }, reason) {
  const old = await sessions.lookup(cookies.sessionToken(req));
  if (old) await sessions.revoke(old.id, { reason });
}

/** @param {AuthRouteDeps} deps */
function signInHandler(deps) {
  const { signIn, cookies, now = Date.now } = deps;
  return busyAware(async ({ req, res, context }) => {
    if (!requireOrigin(req, res)) return;
    const body = await parseBody(req, res, SignInBody);
    if (!body) return;
    const result = await signIn.signIn({ ...body, ip: context.ip, userAgent: userAgentOf(req) });
    if (result.status === 'rate_limited') return rateLimited(res, result.retryAfter);
    if (result.status === 'invalid') {
      return fail(res, 401, 'That email and password don\'t match an account.', { code: 'INVALID_CREDENTIALS' });
    }
    if (result.status === 'sso_required') {
      return fail(res, 403, 'Your organisation signs you in with Google or Microsoft. Use that button instead.', { code: 'SSO_REQUIRED' });
    }
    await endPresentedSession(req, deps, 'signed_in_again');
    if (result.status === 'mfa') {
      setCookies(res, cookies.mfa(result.mfaToken), cookies.clearSession());
      return ok(res, { next: 'mfa', methods: result.methods });
    }
    startSession(res, cookies, result, now());
    return ok(res, { next: result.status });
  });
}

/** @param {AuthRouteDeps} deps */
function signOutHandler({ sessions, cookies }) {
  return async ({ req, res, context }) => {
    const live = context.session ?? await sessions.lookup(cookies.sessionToken(req));
    if (live) await sessions.revoke(live.id, { reason: 'signed_out' });
    setCookies(res, cookies.clearSession(), cookies.clearMfa());
    return noContent(res);
  };
}

/**
 * @param {AuthRouteDeps} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function authRoutes(deps) {
  const passkeysOn = deps.passkeysOn ?? (() => false);
  const oidcProviders = deps.oidcProviders ?? (() => []);
  return [
    { method: 'POST', pattern: /^\/api\/auth\/sign-in$/, access: PUBLIC, handler: signInHandler(deps) },
    // PUBLIC: it must also end a limited (setup) session, and it only ever ends the caller's own.
    { method: 'POST', pattern: /^\/api\/auth\/sign-out$/, access: PUBLIC, handler: signOutHandler(deps) },
    { method: 'GET', pattern: /^\/api\/auth\/methods$/, access: PUBLIC, handler: async ({ res }) =>
      ok(res, { passkeys: passkeysOn(), oidc: [...oidcProviders()] }) },
  ];
}
