// Enforces each route's `access` declaration (user-management spec §9.1, §9.2) before its handler
// runs, and hands the handler the request context. Declarations:
//   PUBLIC                         anyone
//   LEGACY_ANY                     any principal (the M0 placeholder)
//   { perm, resource, filter? }    can(perm, resource) must allow; `resource` is a resolver
//                                  ({ params, url, req, context }) => ResourceRef|null, or a constant
//   ...plus `feature` and `whenOff`: a feature gate with no permission of its own (e.g. the RPC
//   console), and the answer to give when it is off (default: the deny code's own answer).
import { fail } from './http-utils.js';
import { checkFeature } from '../policy/can.js';
import { getPermission } from '../policy/permissions.js';
import { getFeature } from '../features/catalogue.js';

/** Plain words for each deny code; the code itself goes in the body for the page. */
const DENY_TEXT = Object.freeze({
  NOT_FOUND: 'Not found.',
  FEATURE_DISABLED_PLATFORM: 'This feature is switched off for now.',
  NOT_IN_PLAN: 'This feature is not part of your plan.',
  PARENT_CEILING: 'This feature is not part of your plan.',
  PERMISSION_DENIED: "You don't have permission to do this.",
  OUTSIDE_SCHEDULE: 'Your access is not active at this time.',
  OUTSIDE_VALIDITY: 'Your access is not active at this time.',
  IP_NOT_ALLOWED: 'Your access is not allowed from this network.',
  SUPPORT_READ_ONLY: 'Support access is read-only.',
  STEP_UP_REQUIRED: 'Sign in again to continue.',
  ORG_SUSPENDED: 'This organisation is suspended.',
  LIMIT_REACHED: 'Your plan limit has been reached.',
  PLAYBACK_TOO_OLD: 'Recordings that old are outside your access.',
});

const KINDS = Object.freeze(['public', 'legacyAny', 'perm']);

/** Which kind of declaration this is; throws on anything else (a programming error). */
function kindOf(access) {
  const kind = KINDS.find((k) => (k === 'perm' ? typeof access.perm === 'string' : access[k] === true));
  if (!kind) throw new Error(`Unknown access declaration: ${JSON.stringify(access)}`);
  if (kind === 'perm') getPermission(access.perm);
  if (access.feature !== undefined && !getFeature(access.feature)) throw new Error(`unknown feature in access: ${access.feature}`);
  return kind;
}

/** Sends a deny decision, or the route's own answer for a feature gate that is off. */
function sendDeny(res, decision, whenOff) {
  if (whenOff) return fail(res, whenOff.status, whenOff.error, { code: whenOff.code });
  const extra = decision.feature ? { code: decision.code, feature: decision.feature } : { code: decision.code };
  return fail(res, decision.status, DENY_TEXT[decision.code] ?? DENY_TEXT.PERMISSION_DENIED, extra);
}

const resolveResource = async (resource, arg) => (typeof resource === 'function' ? resource(arg) : resource ?? null);

/**
 * The route with its handler behind its access declaration (a new route; the given one is untouched).
 * @param {import('./http-utils.js').Route} route
 * @param {{ contexts: ReturnType<typeof import('./context.js').createRequestContexts> }} deps
 * @returns {import('./http-utils.js').Route}
 */
export function withAccess(route, { contexts }) {
  const { access } = route;
  const kind = kindOf(access);
  const handler = async (arg) => {
    const context = contexts.forRequest(arg.req);
    const gate = access.feature ? checkFeature(context.snap, access.feature) : null;
    if (gate) return sendDeny(arg.res, gate, access.whenOff);
    if (kind !== 'perm') return route.handler({ ...arg, context });
    const ref = await resolveResource(access.resource, { ...arg, context });
    const decision = context.can(access.perm, ref);
    if (!decision.allow) return sendDeny(arg.res, decision, null);
    return route.handler({ ...arg, context: Object.freeze({ ...context, decision }) });
  };
  return Object.freeze({ ...route, handler });
}

/**
 * @param {import('./http-utils.js').Route[]} routes
 * @param {{ contexts: ReturnType<typeof import('./context.js').createRequestContexts> }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export const guardRoutes = (routes, deps) => routes.map((route) => withAccess(route, deps));
