// Support sessions over HTTP (spec §11.2, §11.3, §12.4; the banner's two routes as §12.9 has them).
//   GET  /api/platform/support-sessions?orgId&live&limit&cursor  -> {items, nextCursor}     platform.orgs.read
//   POST /api/platform/support-sessions {orgId, mode, targetUserId?, reason, ticketRef?, minutes?, write?,
//        approvalRequestId?, breakGlass?} -> 201 {session} (+ the rotated session cookie), or
//        202 {approvalRequestId, existing, expiresAt} when the org wants to approve first platform.orgs.enter
//   POST /api/platform/support-sessions/:id/elevate {reason (1-500), approvalRequestId?} -> the session, or
//        202 {approvalRequestId, existing, expiresAt} when the org must approve write first   signed in (below)
//   POST /api/platform/support-sessions/:id/end {reason?} -> {session} (+ cookie when it was one's own)
// The banner calls elevate and end with the capability document's support.id for every kind of session: an
// integrator's own people in a customer org go to the integrator service, everyone else to the platform one.
// Those two are declared signed-in only: can() refuses every platform permission while viewing as someone
// (§8.3), so the services judge them on the staff member themselves (asThemselves), step-up included.
import { PLATFORM } from './resolvers.js';
import { SIGNED_IN } from './access-constants.js';
import { anyBody, ok, path, personRoute, queryOf, setSessionToken } from './platform-route-kit.js';
import { actorOf } from './tenancy-route-kit.js';

const LIST = path('/api/platform/support-sessions');
const ELEVATE = path('/api/platform/support-sessions/:id/elevate');
const END = path('/api/platform/support-sessions/:id/end');

/** Is this the caller's own integrator session (the banner of an installer inside a customer org)? */
const isIntegratorOwn = (principal, id) => principal.support?.id === id && principal.support.via === 'integrator';
/** A person who is not platform staff can only be in an integrator session. */
const integratorPath = (principal, id) => isIntegratorOwn(principal, id) || !principal.staff;

/**
 * @typedef {{ sessions: ReturnType<typeof import('../platform/support-sessions.js').createSupportSessions>,
 *   integrators: ReturnType<typeof import('../platform/integrators.js').createIntegratorService>,
 *   cookies: ReturnType<typeof import('../identity/cookies.js').createCookieJar> }} SupportRouteDeps
 */

/**
 * @param {SupportRouteDeps} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function supportRoutes({ sessions, integrators, cookies }) {
  return [
    {
      method: 'GET', pattern: LIST, access: { perm: 'platform.orgs.read', resource: PLATFORM },
      handler: personRoute({}, async ({ res, url, context }) => ok(res,
        await sessions.list(actorOf(context), queryOf(url, { numbers: ['limit'], booleans: ['live'] })))),
    },
    {
      method: 'POST', pattern: LIST,
      // write: false: the service writes through its own system capability, not the request's org scope.
      access: { perm: 'platform.orgs.enter', resource: PLATFORM, selfAudit: true, noSupport: true, write: false },
      handler: personRoute({ noSupport: true }, async ({ req, res, context }) => {
        const body = await anyBody(req, res);
        if (!body) return undefined;
        const started = await sessions.start(actorOf(context), body);
        if (started.pending) {
          const { approvalRequestId, existing, expiresAt } = started.pending;
          return ok(res, { approvalRequestId, existing: existing === true, expiresAt: expiresAt ?? null }, 202);
        }
        setSessionToken(res, cookies, started.token, context);
        return ok(res, { session: started.session }, 201);
      }),
    },
    {
      method: 'POST', pattern: ELEVATE, access: SIGNED_IN,
      handler: personRoute({}, async ({ req, res, params, context }) => {
        const body = await anyBody(req, res);
        if (!body) return undefined;
        const actor = actorOf(context);
        const session = integratorPath(context.principal, params.id)
          ? await integrators.elevateChild(actor, params.id, body)
          : await sessions.elevate(actor, params.id, body);
        if (session.pending) {
          const { approvalRequestId, existing, expiresAt } = session.pending;
          return ok(res, { approvalRequestId, existing: existing === true, expiresAt: expiresAt ?? null }, 202);
        }
        return ok(res, session);
      }),
    },
    {
      method: 'POST', pattern: END, access: SIGNED_IN,
      handler: personRoute({}, async ({ req, res, params, context }) => {
        const body = await anyBody(req, res);
        if (!body) return undefined;
        const actor = actorOf(context);
        const ended = integratorPath(context.principal, params.id)
          ? await integrators.leave(actor, params.id)
          : await sessions.end(actor, params.id, body);
        setSessionToken(res, cookies, ended.token, context);
        return ok(res, { session: ended.session });
      }),
    },
  ];
}
