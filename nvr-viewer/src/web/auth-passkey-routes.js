// Passkey routes (spec §10.3, §10.5, §12.1). Mounted with the other identity routes (identity-routes.js
// extraRoutes). GET /api/auth/methods ({passkeys}) is in auth-routes.js; pass it passkeysOn: () =>
// passkeys.available.
//   POST   /api/auth/passkey/options          -> PublicKeyCredentialRequestOptionsJSON (usernameless)
//   POST   /api/auth/passkey/verify {webauthn} -> {next: 'done'} + the session cookie (a passkey is both factors)
//   GET    /api/me/passkeys                    -> {items: [{id, name, createdAt, lastUsedAt, deviceType, backedUp}]}
//   POST   /api/me/passkeys/options            -> PublicKeyCredentialCreationOptionsJSON          (step-up)
//   POST   /api/me/passkeys {webauthn, name?}  -> 201 the new item                                (step-up)
//   PATCH  /api/me/passkeys/:id {name}         -> the item                                        (step-up)
//   DELETE /api/me/passkeys/:id                -> 204; the user's other sessions end              (step-up)
//                                                 409 MFA_REQUIRED for the last second factor of someone required to use one
// Without a domain: 409 PASSKEYS_UNAVAILABLE on options, verify and register.
import { z } from 'zod';
import { plainName } from '../identity/names.js';
import { fail, ok } from './http-utils.js';
import { PUBLIC, SIGNED_IN_SELF } from './access-constants.js';
import { noContent, parseBody, rateLimitedFor, requireOrigin, userAgentOf } from './auth-http.js';
import { startSession, endPresentedSession } from './auth-routes.js';
import { userOr401 } from './auth-route-kit.js';
import { PasskeyError, NAME_MAX } from '../identity/webauthn.js';
import { ipSubject } from '../identity/throttle.js';

const OPTIONS_LIMIT = Object.freeze({ limit: 30, windowMs: 15 * 60_000 });
const b64u = z.string().max(16_384).regex(/^[A-Za-z0-9_-]*$/);
const WebAuthnJSON = z.looseObject({
  id: b64u.max(1024), rawId: b64u.max(1024), type: z.literal('public-key'),
  response: z.looseObject({ clientDataJSON: b64u }),
});
const Empty = z.object({}).strict();
const Verify = z.object({ webauthn: WebAuthnJSON }).strict();
const Register = z.object({ webauthn: WebAuthnJSON, name: z.string().max(NAME_MAX * 2).optional() }).strict();
const Rename = z.object({ name: plainName(NAME_MAX) }).strict();
const ID = /^\/api\/me\/passkeys\/(?<id>[^/]+)$/;

const STATUS = Object.freeze({ PASSKEYS_UNAVAILABLE: 409, PASSKEY_FAILED: 401, PASSKEY_EXISTS: 409, PASSKEY_LIMIT: 409, MFA_REQUIRED: 409 });

/** Answers a PasskeyError; rethrows anything else. */
function sendError(res, err) {
  if (!(err instanceof PasskeyError)) throw err;
  return fail(res, STATUS[err.code] ?? 400, err.message, { code: err.code });
}

/** Runs a handler, answering PasskeyErrors. */
const answering = (handler) => async (arg) => {
  try {
    return await handler(arg);
  } catch (err) {
    return sendError(arg.res, err);
  }
};

/**
 * @param {{
 *   passkeys: ReturnType<typeof import('../identity/webauthn.js').createPasskeys>,
 *   sessions: ReturnType<typeof import('../identity/sessions.js').createSessions>,
 *   cookies: ReturnType<typeof import('../identity/cookies.js').createCookieJar>,
 *   throttle: ReturnType<typeof import('../identity/throttle.js').createThrottle>,
 *   audit?: import('../identity/sign-in.js').AuditSink,
 *   now?: () => number,
 * }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function authPasskeyRoutes(deps) {
  return [...signInRoutes(deps), ...accountRoutes(deps)];
}

/** Usernameless sign-in. */
function signInRoutes(deps) {
  const { passkeys, sessions, cookies, throttle, audit, now = Date.now } = deps;
  const options = answering(async ({ req, res, context }) => {
    if (!requireOrigin(req, res)) return;
    if (!(await parseBody(req, res, Empty))) return;
    const verdict = await throttle.hit({ key: `passkey-options:${ipSubject(context.ip)}`, ...OPTIONS_LIMIT });
    if (!verdict.allowed) return rateLimitedFor(res, verdict);
    return ok(res, await passkeys.authenticationOptions());
  });
  const verify = answering(async ({ req, res, context }) => {
    if (!requireOrigin(req, res)) return;
    const body = await parseBody(req, res, Verify);
    if (!body) return;
    const verdict = await throttle.checkSignIn({ ip: context.ip });
    if (!verdict.allowed) return rateLimitedFor(res, verdict);
    let who;
    try {
      who = await passkeys.authenticate({ response: body.webauthn });
    } catch (err) {
      if (err instanceof PasskeyError && err.code === 'PASSKEY_FAILED') await throttle.recordFailure({ ip: context.ip });
      throw err;
    }
    await endPresentedSession(req, deps, 'signed_in_again');
    const made = await sessions.create({ userId: who.userId, amr: ['webauthn'], ip: context.ip, userAgent: userAgentOf(req) });
    await throttle.recordSuccess({ userId: who.userId });
    await audit?.write({ action: 'auth.sign_in', outcome: 'allowed', method: 'passkey', userId: who.userId, ip: context.ip ?? null });
    startSession(res, cookies, made, now());
    return ok(res, { next: 'done' });
  });
  return [
    { method: 'POST', pattern: /^\/api\/auth\/passkey\/options$/, access: PUBLIC, handler: options },
    { method: 'POST', pattern: /^\/api\/auth\/passkey\/verify$/, access: PUBLIC, handler: verify },
  ];
}

/** The account page's passkey list (step-up for every change, spec §12.1). */
function accountRoutes({ passkeys }) {
  const list = async ({ res, context }) => {
    const userId = userOr401(context, res);
    if (userId) ok(res, { items: await passkeys.list(userId) });
  };
  const registerOptions = answering(async ({ req, res, context }) => {
    const userId = userOr401(context, res, { fresh: true });
    if (!userId || !(await parseBody(req, res, Empty))) return;
    ok(res, await passkeys.registrationOptions({ userId }));
  });
  const register = answering(async ({ req, res, context }) => {
    const userId = userOr401(context, res, { fresh: true });
    const body = userId && await parseBody(req, res, Register);
    if (!body) return;
    ok(res, await passkeys.register({ userId, response: body.webauthn, name: body.name }), 201);
  });
  const rename = async ({ req, res, params, context }) => {
    const userId = userOr401(context, res, { fresh: true });
    const body = userId && await parseBody(req, res, Rename);
    if (!body) return;
    const item = await passkeys.rename(userId, params.id, body.name);
    if (!item) return fail(res, 404, 'That passkey was not found.', { code: 'NOT_FOUND' });
    ok(res, item);
  };
  const remove = answering(async ({ res, params, context }) => {
    const userId = userOr401(context, res, { fresh: true });
    if (!userId) return;
    const removed = await passkeys.remove({ userId, id: params.id, sessionId: context.principal.sessionId ?? null });
    if (!removed) return fail(res, 404, 'That passkey was not found.', { code: 'NOT_FOUND' });
    noContent(res);
  });
  return [
    { method: 'GET', pattern: /^\/api\/me\/passkeys$/, access: SIGNED_IN_SELF, handler: list },
    { method: 'POST', pattern: /^\/api\/me\/passkeys\/options$/, access: SIGNED_IN_SELF, handler: registerOptions },
    { method: 'POST', pattern: /^\/api\/me\/passkeys$/, access: SIGNED_IN_SELF, handler: register },
    { method: 'PATCH', pattern: ID, access: SIGNED_IN_SELF, handler: rename },
    { method: 'DELETE', pattern: ID, access: SIGNED_IN_SELF, handler: remove },
  ];
}
