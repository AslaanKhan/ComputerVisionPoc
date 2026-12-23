// The signed-in user's own account (user-management spec §12.1). Mounted only with NVR_APP_AUTH=required.
//   GET    /api/me                      -> {user: {id, email, displayName, locale, timezone, mfa: {totp, passkeys}},
//                                           orgs: [{id, name, kind, role, isActive}], staff?: {role}}
//   PATCH  /api/me {displayName?, locale?, timezone?} -> the user
//   POST   /api/me/password {current, next} -> {}; every other session ends (a refused password: 400 VALIDATION;
//                                           wrong current ones count as failed sign-ins: 429 RATE_LIMITED)
//   GET    /api/me/sessions             -> {items: [{id, current, ip, userAgent, createdAt, lastSeenAt}], nextCursor: null}
//   DELETE /api/me/sessions/:id         -> 204 (ending the current one also clears its cookie)
//   POST   /api/me/sessions/revoke-all  -> {revoked: true}; every session but this one ends (§10.3)
// GET /api/me also carries `capabilities` (§8.5); capability-routes.js has the document's own routes.
import { z } from 'zod';
import { fail, ok } from './http-utils.js';
import { SIGNED_IN, SIGNED_IN_SELF } from './access-constants.js';
import { setCookies } from '../identity/cookies.js';
import { PasswordChangeError } from '../identity/account.js';
import { sendWeakPassword } from './auth-route-kit.js';
import { busyAware, noContent, parseBody, rateLimited, userOnly } from './auth-http.js';
import { capabilityRoutes, documentFor } from './capability-routes.js';
import { DISPLAY_NAME_MAX, plainName } from '../identity/names.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isTimeZone = (tz) => {
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; }
};

const ProfilePatch = z.object({
  displayName: plainName(DISPLAY_NAME_MAX).optional(),
  locale: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/).max(35).optional(),
  timezone: z.string().max(64).refine(isTimeZone).nullable().optional(),
}).strict();
const PasswordChange = z.object({ current: z.string().max(1024), next: z.string().max(1024) }).strict();

/**
 * @typedef {{ account: ReturnType<typeof import('../identity/account.js').createAccount>,
 *   sessions: ReturnType<typeof import('../identity/sessions.js').createSessions>,
 *   cookies: ReturnType<typeof import('../identity/cookies.js').createCookieJar>,
 *   policy?: import('./context.js').PolicyDeps|null }} MeRouteDeps
 */

/** @param {number} ms */
const iso = (ms) => new Date(ms).toISOString();

/** @param {MeRouteDeps} deps */
function passwordHandler({ account }) {
  return busyAware(async ({ req, res, context }) => {
    const body = await parseBody(req, res, PasswordChange);
    if (!body) return;
    try {
      await account.changePassword({ userId: context.principal.userId, sessionId: context.principal.sessionId, ip: context.ip, ...body });
    } catch (err) {
      if (!(err instanceof PasswordChangeError)) throw err;
      if (err.code === 'RATE_LIMITED') return rateLimited(res, err.retryAfter);
      if (err.code === 'INVALID_CREDENTIALS') return fail(res, 400, 'Your current password isn\'t right.', { code: 'INVALID_CREDENTIALS' });
      return sendWeakPassword(res, err.problems, 'next'); // §12.9: VALIDATION with details.issues
    }
    return ok(res, {});
  });
}

/** @param {MeRouteDeps} deps */
function sessionRoutes({ sessions, cookies }) {
  const list = async ({ res, context }) => {
    const items = (await sessions.listForUser(context.principal.userId)).map((s) => ({
      id: s.id, current: s.id === context.principal.sessionId, ip: s.ip, userAgent: s.userAgent,
      createdAt: iso(s.createdAt), lastSeenAt: iso(s.lastSeenAt),
    }));
    return ok(res, { items, nextCursor: null });
  };
  const remove = async ({ res, params, context }) => {
    const id = String(params.id ?? '').toLowerCase();
    const ended = UUID_RE.test(id) && await sessions.revoke(id, { userId: context.principal.userId, reason: 'signed_out_elsewhere' });
    if (!ended) return fail(res, 404, 'That session has already ended.', { code: 'NOT_FOUND' });
    if (id === context.principal.sessionId) setCookies(res, cookies.clearSession());
    return noContent(res);
  };
  const revokeAll = async ({ res, context }) => {
    await sessions.endOthers(context.principal.userId, { keepSessionId: context.principal.sessionId });
    return ok(res, { revoked: true });
  };
  return [
    { method: 'GET', pattern: /^\/api\/me\/sessions$/, access: SIGNED_IN_SELF, handler: list },
    { method: 'DELETE', pattern: /^\/api\/me\/sessions\/(?<id>[^/]+)$/, access: { ...SIGNED_IN_SELF, audit: 'account.session_end' }, handler: remove },
    { method: 'POST', pattern: /^\/api\/me\/sessions\/revoke-all$/, access: { ...SIGNED_IN_SELF, audit: 'account.sessions_revoke' }, handler: revokeAll },
  ];
}

/**
 * @param {MeRouteDeps} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function meRoutes(deps) {
  const { account, sessions } = deps;
  /**
   * The page is opening and the session's org gives nothing any more (left a support session, removed from the
   * org, the org suspended or deleted): back to an org of their own, or the page would be empty until the next sign-in. Only here, when a
   * page loads: an open page never changes org under the person's hands.
   */
  const homeAgain = async (context) => {
    const { userId, sessionId, support } = context.principal;
    const orgId = support ? null : await sessions.returnHome(sessionId, userId);
    if (!orgId) return null;
    const session = { ...context.session, activeOrgId: orgId };
    return { orgId, capabilities: await documentFor(deps, { ...context, session, snap: null, versions: null }, orgId) };
  };
  const getMe = async ({ res, context }) => {
    const doc = await account.me(context.principal.userId, context.session?.activeOrgId ?? null);
    if (!doc) return fail(res, 401, 'Sign in to continue.', { code: 'UNAUTHENTICATED' });
    const capabilities = await documentFor(deps, context, context.snap?.org.id ?? null);
    // Only staff in a support session may be in an org that is not active.
    if (capabilities && (capabilities.org.status === 'active' || context.principal.support)) return ok(res, { ...doc, capabilities });
    const home = await homeAgain(context);
    if (home) return ok(res, { ...await account.me(context.principal.userId, home.orgId), capabilities: home.capabilities });
    return ok(res, { ...doc, capabilities: null, closedOrg: await account.closedOrgOf(context.principal.userId) });
  };
  const patchMe = async ({ req, res, context }) => {
    const patch = await parseBody(req, res, ProfilePatch);
    if (!patch) return;
    return ok(res, await account.updateProfile(context.principal.userId, patch));
  };
  return userOnly([
    { method: 'GET', pattern: /^\/api\/me$/, access: SIGNED_IN, handler: getMe },
    // Own profile: never through impersonation, or it would rename the staff member (userId is the staff's).
    { method: 'PATCH', pattern: /^\/api\/me$/, access: SIGNED_IN_SELF, handler: patchMe },
    { method: 'POST', pattern: /^\/api\/me\/password$/, access: { ...SIGNED_IN_SELF, audit: 'account.password_change' }, handler: passwordHandler(deps) },
    ...sessionRoutes(deps),
  ]).concat(capabilityRoutes(deps));
}

