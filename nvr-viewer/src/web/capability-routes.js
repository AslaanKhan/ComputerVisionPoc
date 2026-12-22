// "What can I use here" (user-management spec §8.5, §12.1; T3.14 wiring, built with T2.4):
//   GET /api/me/capabilities?org=<id>  -> the capability document (§8.5) for the active org, or another of
//                                         the user's own orgs
//   PUT /api/me/active-org {orgId}     -> {capabilities}; switches this session's org (a member only, for now;
//                                         orgs reached through grants and support sessions come later)
// The document is built from can() (src/policy/capabilities.js). While the policy cache is not wired, or
// the session has no org, a signed-in user acts as the legacy principal (context.js's M2 bridge), and the
// document says so (mode 'legacy').
import { z } from 'zod';
import { fail, ok } from './http-utils.js';
import { SIGNED_IN } from './access-constants.js';
import { buildCapabilities } from '../policy/capabilities.js';
import { LEGACY_PRINCIPAL } from './context.js';
import { parseBody, userOnly } from './auth-http.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ActiveOrg = z.object({ orgId: z.string().regex(UUID_RE) }).strict();

/**
 * @typedef {{ account: ReturnType<typeof import('../identity/account.js').createAccount>,
 *   sessions: ReturnType<typeof import('../identity/sessions.js').createSessions>,
 *   policy?: import('./context.js').PolicyDeps|null }} CapabilityRouteDeps
 */

/** The capability document of `orgId` for the request's user, or null when it is not one of their orgs. */
export async function documentFor({ account, policy }, context, orgId) {
  const me = await account.me(context.principal.userId, orgId);
  if (!me) return null;
  const org = me.orgs.find((o) => o.id === orgId);
  const user = { id: me.user.id, name: me.user.displayName, email: me.user.email, mfa: me.user.mfa.totp || me.user.mfa.passkeys > 0 };
  if (!policy || !orgId) return buildCapabilities({ principal: LEGACY_PRINCIPAL, snap: context.snap, ctx: context.policyCtx, user });
  if (!org) return null;
  const { snapshot, versions } = orgId === context.session?.activeOrgId && context.versions
    ? { snapshot: context.snap, versions: context.versions }
    : await policy.cache.getBuilt({ principalKey: `user:${me.user.id}`, orgId, userId: me.user.id });
  return buildCapabilities({ principal: context.principal, snap: snapshot, ctx: context.policyCtx, versions, user, orgName: org.name });
}

/**
 * @param {CapabilityRouteDeps} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function capabilityRoutes(deps) {
  const get = async ({ res, url, context }) => {
    const asked = url.searchParams.get('org');
    if (asked !== null && !UUID_RE.test(asked)) return fail(res, 404, 'Not found.', { code: 'NOT_FOUND' });
    const doc = await documentFor(deps, context, asked ?? context.session?.activeOrgId ?? null);
    return doc ? ok(res, doc) : fail(res, 404, 'Not found.', { code: 'NOT_FOUND' });
  };
  const setActive = async ({ req, res, context }) => {
    const body = await parseBody(req, res, ActiveOrg);
    if (!body) return;
    const { userId, sessionId } = context.principal;
    if (!(await deps.sessions.setActiveOrg(sessionId, userId, body.orgId))) return fail(res, 404, 'Not found.', { code: 'NOT_FOUND' });
    const session = { ...context.session, activeOrgId: body.orgId };
    const doc = await documentFor(deps, { ...context, session, versions: null }, body.orgId);
    return ok(res, { capabilities: doc });
  };
  return userOnly([
    { method: 'GET', pattern: /^\/api\/me\/capabilities$/, access: SIGNED_IN, handler: get },
    { method: 'PUT', pattern: /^\/api\/me\/active-org$/, access: SIGNED_IN, handler: setActive },
  ]);
}
