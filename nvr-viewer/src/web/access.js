// Enforces each route's `access` declaration (user-management spec §9.1, §9.2) before its handler
// runs, and hands the handler the request context. Declarations:
//   PUBLIC                         anyone
//   SIGNED_IN                      any signed-in principal (user, guest, API key; the legacy
//                                  principal, which exists only while NVR_APP_AUTH=off)
//   LEGACY_ANY                     the legacy principal only (the M0 placeholder)
//   { perm, resource, also? }      can(perm, resource) must allow, and each of `also`; `resource` is a
//                                  resolver ({ params, url, req, context }) => ResourceRef|null
//                                  (src/web/resolvers.js), or a constant
//   ...plus `feature` and `whenOff`: a feature gate with no permission of its own (e.g. the RPC
//   console), and the answer to give when it is off (default: the deny code's own answer).
// The legacy principal is judged without a resource (can() allows it everything its features allow),
// so resolvers run only for real principals: in milestone M0 nothing reads a body or a row early.
// Each handler runs in its database scope (§4.2: orgIds, writeOrgId from the decision), given as
// context.scope and through request-scope.js; an X-Nvr-Org out of reach answers 404 (context.js).
import { fail } from './http-utils.js';
import { checkFeature } from '../policy/can.js';
import { getPermission } from '../policy/permissions.js';
import { getFeature } from '../features/catalogue.js';
import { POLICY_HEADER } from '../policy/capabilities.js';
import { deny } from '../policy/decision.js';
import { runInScope } from './request-scope.js';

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
  STEP_UP_REQUIRED: 'Confirm it\'s you to continue.',
  ORG_SUSPENDED: 'This organisation is suspended.',
  LIMIT_REACHED: 'Your plan limit has been reached.',
  PLAYBACK_TOO_OLD: 'Recordings that old are outside your access.',
  UNAUTHENTICATED: 'Sign in to continue.',
});

/**
 * Principal kinds that count as signed in. The legacy one is made only while auth is off (context.js);
 * 'anonymous' and 'setup' (a password sign-in that may only set up 2FA) never count.
 */
const SIGNED_IN_KINDS = Object.freeze(new Set(['user', 'guest', 'apiKey', 'legacy']));
/** Spec §9.9: UNAUTHENTICATED is the one code that sends the page to sign-in. */
const NOT_SIGNED_IN = Object.freeze({ allow: false, code: 'UNAUTHENTICATED', status: 401 });
const NOT_LEGACY = Object.freeze({ allow: false, code: 'PERMISSION_DENIED', status: 403 });
const isSignedIn = (principal) => SIGNED_IN_KINDS.has(principal?.kind);

const KINDS = Object.freeze(['public', 'signedIn', 'legacyAny', 'perm']);

/** Which kind of declaration this is; throws on anything else, or on more than one kind (programming errors). */
function kindOf(access) {
  const kinds = KINDS.filter((k) => (k === 'perm' ? typeof access.perm === 'string' : access[k] === true));
  if (kinds.length > 1) throw new Error(`Access declaration of more than one kind (${kinds.join(', ')}): ${JSON.stringify(access)}`);
  const [kind] = kinds;
  if (!kind) throw new Error(`Unknown access declaration: ${JSON.stringify(access)}`);
  if (kind === 'perm') checkPermFields(access);
  if (access.feature !== undefined && !getFeature(access.feature)) throw new Error(`unknown feature in access: ${access.feature}`);
  return kind;
}

/** Every permission named in a declaration must exist (getPermission throws otherwise). */
function checkPermFields(access) {
  getPermission(access.perm);
  if (Array.isArray(access.also)) access.also.forEach(getPermission);
  else if (access.also !== undefined && typeof access.also !== 'function') throw new Error('access.also must be a list or a function');
  if (access.owner !== undefined) getPermission(access.owner.orPerm);
}

/**
 * The extra permissions on the same resource: `also`, and, until the creator check exists (M3), the
 * `owner` alternative's permission for everyone (stricter than the spec, never looser).
 */
const extraPerms = (access, arg) => [
  ...(typeof access.also === 'function' ? access.also(arg) : access.also ?? []),
  ...(access.owner ? [access.owner.orPerm] : []),
];

/** The first deny among the permission and its `also`, or the allow of the permission. */
async function decide(access, arg, context) {
  const ref = context.principal.kind === 'legacy' ? null : await resolveResource(access.resource, { ...arg, context });
  const decision = context.can(access.perm, ref);
  if (!decision.allow) return { decision, ref };
  const denied = extraPerms(access, arg).map((perm) => context.can(perm, ref)).find((d) => !d.allow);
  return { decision: denied ?? decision, ref };
}

/** Sends a deny decision, or the route's own answer for a feature gate that is off. */
function sendDeny(res, decision, whenOff) {
  if (whenOff) return fail(res, whenOff.status, whenOff.error, { code: whenOff.code });
  // method: a step-up that must be made with a passkey (or TOTP while passkeys are unavailable).
  const extra = {
    code: decision.code,
    ...(decision.feature ? { feature: decision.feature } : {}),
    ...(decision.method ? { method: decision.method } : {}),
  };
  return fail(res, decision.status, DENY_TEXT[decision.code] ?? DENY_TEXT.PERMISSION_DENIED, extra);
}

/**
 * The refusal that comes before anything else, or null when the principal may go on: every route but a
 * PUBLIC one needs someone signed in (401 UNAUTHENTICATED), and LEGACY_ANY needs the legacy principal.
 */
function kindDeny(kind, principal) {
  if (kind !== 'public' && !isSignedIn(principal)) return NOT_SIGNED_IN;
  if (kind === 'legacyAny') return principal?.kind === 'legacy' ? null : NOT_LEGACY;
  return null;
}

/**
 * The database scope of the handler (§9.1, §4.2): orgIds = the active org and the resource's org; writeOrgId =
 * the resource's org (else the active one) when the permission writes. The legacy principal's comes with its
 * context (the one org its rows live in).
 * @param {import('./context.js').RequestContext} context @param {string|null} perm
 * @param {import('../policy/tree.js').ResourceRef|null} ref
 * @returns {import('./context.js').DbScope}
 */
function scopeFor(context, perm, ref) {
  if (context.scope) return context.scope;
  const active = context.snap?.org.id ?? null;
  const resOrg = ref?.orgId ?? null;
  const writes = perm !== null && getPermission(perm).isWrite;
  return Object.freeze({
    orgIds: Object.freeze([...new Set([active, resOrg].filter(Boolean))]),
    writeOrgId: writes ? resOrg ?? active : null,
    userId: context.principal.userId ?? null,
    requestId: context.requestId,
  });
}

/** Runs the handler with the scope (and the decision) in its context and in the async store (request-scope.js). */
const handleIn = (route, arg, context, extra) => runInScope(
  { scope: extra.scope, entitlements: context.snap?.entitlements ?? null },
  () => route.handler({ ...arg, context: Object.freeze({ ...context, ...extra }) }),
);

/** A feature gate; without an org there is nothing to switch on. */
const featureGate = (snap, feature) => (snap ? checkFeature(snap, feature) : deny('NOT_FOUND'));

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
    const context = await contexts.forRequest(arg.req);
    // X-Nvr-Policy (§8.5): the UI reloads its capability document when this changes.
    if (typeof context.policyVersion === 'string' && typeof arg.res.setHeader === 'function' && !arg.res.headersSent) {
      arg.res.setHeader(POLICY_HEADER, context.policyVersion);
    }
    // Who is asking comes first: a feature's state is not told to someone who may not ask at all.
    const denied = kindDeny(kind, context.principal);
    if (denied) return sendDeny(arg.res, denied, null);
    // X-Nvr-Org named an org out of reach: nothing is told about it.
    if (kind !== 'public' && context.orgRefused) return sendDeny(arg.res, deny('NOT_FOUND'), null);
    const gate = access.feature ? featureGate(context.snap, access.feature) : null;
    if (gate) return sendDeny(arg.res, gate, access.whenOff);
    if (kind !== 'perm') {
      const scope = scopeFor(context, null, null);
      return handleIn(route, arg, context, { scope });
    }
    const { decision, ref } = await decide(access, arg, context);
    if (!decision.allow) return sendDeny(arg.res, decision, null);
    const scope = scopeFor(context, access.perm, ref);
    return handleIn(route, arg, context, { decision, scope });
  };
  return Object.freeze({ ...route, handler });
}

/**
 * @param {import('./http-utils.js').Route[]} routes
 * @param {{ contexts: ReturnType<typeof import('./context.js').createRequestContexts> }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export const guardRoutes = (routes, deps) => routes.map((route) => withAccess(route, deps));
