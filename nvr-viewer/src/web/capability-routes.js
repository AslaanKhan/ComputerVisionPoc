// "What can I use here" (user-management spec §8.5, §12.1; T3.14 wiring, built with T2.4):
//   GET /api/me/capabilities?org=<id>  -> the capability document (§8.5) for the active org, or another of
//                                         the user's own orgs
//   PUT /api/me/active-org {orgId}     -> {capabilities}; switches this session's org: one they are a member of,
//                                         or one that shares something with them now ("Shared with me", §12.9:
//                                         they act there with the grant's rights only)
// The document is built from can() (src/policy/capabilities.js) on the request's own snapshot when it asks
// about the request's org (so a support session gets the org it is in), else on the user's snapshot of one
// of their own orgs. Without an org there is no document (404).
import { z } from 'zod';
import { fail, ok } from './http-utils.js';
import { SIGNED_IN } from './access-constants.js';
import { buildCapabilities } from '../policy/capabilities.js';
import { validityState } from '../policy/constraints.js';
import { LEGACY_PRINCIPAL } from './context.js';
import { parseBody, userOnly } from './auth-http.js';
import { sendGuestCapabilities } from './guest-routes.js';
import { MFA_SETUP_REQUIRED_TEXT, twoFactorGate } from './two-factor-gate.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ActiveOrg = z.object({ orgId: z.string().regex(UUID_RE) }).strict();

/**
 * @typedef {{ account: ReturnType<typeof import('../identity/account.js').createAccount>,
 *   sessions: ReturnType<typeof import('../identity/sessions.js').createSessions>,
 *   policy?: import('./context.js').PolicyDeps|null }} CapabilityRouteDeps
 */

/** An active member of the snapshot's org (support staff are not; their session is judged on its own). */
const activeMemberOf = (snapshot, userId) => snapshot.membership?.status === 'active' && snapshot.membership.userId === userId;

/**
 * A grant of theirs here that holds now. The snapshot already drops revoked grants and keeps only the
 * user's own (to them, their groups, their orgs); ended and not-yet-started ones are dropped here, as
 * PUT /api/me/active-org does (sessions.js SHARES_WITH_USER).
 */
const liveGrantHere = (snapshot, now) => (snapshot.grants ?? [])
  .some((g) => g.orgId === snapshot.org.id && !g.revokedAt && validityState(g, now).ok);

/**
 * The capability document of `orgId` for the request's user, or null when it is not an org they reach: a
 * member, someone with a grant there that holds now, or staff in a support session there (review fix: an
 * ended grant, or one withdrawn after switching in, told the org's name, plan and switches).
 */
export async function documentFor({ account, policy }, context, orgId) {
  const me = orgId ? await account.me(context.principal.userId, orgId) : null;
  if (!me) return null;
  const user = { id: me.user.id, name: me.user.displayName, email: me.user.email, mfa: me.user.mfa.totp || me.user.mfa.passkeys > 0 };
  if (!policy) return buildCapabilities({ principal: LEGACY_PRINCIPAL, snap: context.snap, ctx: context.policyCtx, user });
  const org = me.orgs.find((o) => o.id === orgId);
  const current = Boolean(context.snap && context.versions) && context.snap.org.id === orgId;
  const { snapshot, versions } = current
    ? { snapshot: context.snap, versions: context.versions }
    : await policy.cache.getBuilt({ principalKey: `user:${me.user.id}`, orgId, userId: me.user.id })
      .catch((err) => { if (err?.code === 'NOT_FOUND') return { snapshot: null }; throw err; });
  if (!snapshot) return null;
  const inSupport = current && Boolean(context.principal.support);
  const member = !context.principal.support && activeMemberOf(snapshot, me.user.id);
  // A suspended member keeps nothing here, their own grants included (policy/rights.js).
  if (!inSupport && snapshot.membership?.status === 'suspended') return null;
  if (!inSupport && !member && !liveGrantHere(snapshot, context.policyCtx.now)) return null;
  // The org's own active members are told of a break-glass entry (§11.6); people it shares with and staff
  // in a support session are not.
  const breakGlassNotice = member && account.breakGlassOf ? await account.breakGlassOf(orgId, context.policyCtx.now) : null;
  return buildCapabilities({ principal: context.principal, snap: snapshot, ctx: context.policyCtx, versions, user,
    orgName: org?.name ?? null, breakGlassNotice });
}

/**
 * "Shared with me" into an org that requires 2FA, from a session without a second factor (two-factor-gate.js):
 * refused. A member may switch; their requests there are then the setup session's.
 */
async function sharedOrgNeeds2fa({ policy }, principal, orgId) {
  if (!policy) return false;
  const built = await policy.cache.getBuilt({ principalKey: `user:${principal.userId}`, orgId, userId: principal.userId })
    .catch((err) => { if (err?.code === 'NOT_FOUND') return null; throw err; });
  return twoFactorGate(principal, built?.snapshot ?? null) === 'refuse';
}

/**
 * @param {CapabilityRouteDeps} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function capabilityRoutes(deps) {
  const get = async ({ res, url, context }) => {
    const asked = url.searchParams.get('org');
    if (asked !== null && !UUID_RE.test(asked)) return fail(res, 404, 'Not found.', { code: 'NOT_FOUND' });
    const doc = await documentFor(deps, context, asked ?? context.snap?.org.id ?? null);
    return doc ? ok(res, doc) : fail(res, 404, 'Not found.', { code: 'NOT_FOUND' });
  };
  const setActive = async ({ req, res, context }) => {
    const body = await parseBody(req, res, ActiveOrg);
    if (!body) return;
    const { userId, sessionId } = context.principal;
    if (await sharedOrgNeeds2fa(deps, context.principal, body.orgId)) {
      return fail(res, 403, MFA_SETUP_REQUIRED_TEXT, { code: 'MFA_SETUP_REQUIRED' });
    }
    if (!(await deps.sessions.setActiveOrg(sessionId, userId, body.orgId))) return fail(res, 404, 'Not found.', { code: 'NOT_FOUND' });
    const session = { ...context.session, activeOrgId: body.orgId };
    const doc = await documentFor(deps, { ...context, session, snap: null, versions: null }, body.orgId);
    return ok(res, { capabilities: doc });
  };
  const [getRoute, putRoute] = userOnly([
    { method: 'GET', pattern: /^\/api\/me\/capabilities$/, access: SIGNED_IN, handler: get },
    { method: 'PUT', pattern: /^\/api\/me\/active-org$/, access: SIGNED_IN, handler: setActive },
  ]);
  // A guest link's visitor gets the document of their link (guest-routes.js); API keys stay refused.
  const getForGuestsToo = (arg) => (arg.context.principal.kind === 'guest' ? sendGuestCapabilities(arg) : getRoute.handler(arg));
  return [{ ...getRoute, handler: getForGuestsToo }, putRoute];
}
