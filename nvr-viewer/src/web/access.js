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
import { shouldAudit } from '../audit/audit.js';
import { ownerKeyOf } from './list-filter.js';
import { MFA_SETUP_REQUIRED_TEXT } from './two-factor-gate.js';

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
  MFA_SETUP_REQUIRED: MFA_SETUP_REQUIRED_TEXT,
});

/**
 * Principal kinds that count as signed in. The legacy one is made only while auth is off (context.js);
 * 'anonymous' and 'setup' (a password sign-in that may only set up 2FA) never count.
 */
const SIGNED_IN_KINDS = Object.freeze(new Set(['user', 'guest', 'apiKey', 'legacy']));
/** Spec §9.9: UNAUTHENTICATED is the one code that sends the page to sign-in. */
const NOT_SIGNED_IN = Object.freeze({ allow: false, code: 'UNAUTHENTICATED', status: 401 });
const NOT_LEGACY = Object.freeze({ allow: false, code: 'PERMISSION_DENIED', status: 403 });
const NO_SUPPORT = NOT_LEGACY;
/** Principals an audit row cannot name: nobody signed in, and the legacy one (auth off). */
const UNNAMED_KINDS = Object.freeze(new Set(['anonymous', 'legacy']));
/** The refusals after which anyCamera and filter routes look below the resource. */
const BELOW_CODES = Object.freeze(new Set(['PERMISSION_DENIED', 'NOT_FOUND']));
/** The longest User-Agent kept in an audit row. */
const MAX_AGENT_CHARS = 300;
const isSignedIn = (principal) => SIGNED_IN_KINDS.has(principal?.kind);

const KINDS = Object.freeze(['public', 'signedIn', 'legacyAny', 'perm']);
/** An audit action as the audit log takes it (src/audit/entry.js): "area.what". */
const AUDIT_ACTION = /^[a-z][a-z_]*(\.[a-z_]+)+$/;

/** Which kind of declaration this is; throws on anything else, or on more than one kind (programming errors). */
function kindOf(access) {
  const kinds = KINDS.filter((k) => (k === 'perm' ? typeof access.perm === 'string' : access[k] === true));
  if (kinds.length > 1) throw new Error(`Access declaration of more than one kind (${kinds.join(', ')}): ${JSON.stringify(access)}`);
  const [kind] = kinds;
  if (!kind) throw new Error(`Unknown access declaration: ${JSON.stringify(access)}`);
  if (kind === 'perm') checkPermFields(access);
  if (access.feature !== undefined && !getFeature(access.feature)) throw new Error(`unknown feature in access: ${access.feature}`);
  if (access.audit !== undefined && !AUDIT_ACTION.test(String(access.audit))) throw new Error(`bad audit action in access: ${access.audit}`);
  return kind;
}

/** Every permission named in a declaration must exist (getPermission throws otherwise). */
function checkPermFields(access) {
  getPermission(access.perm);
  if (Array.isArray(access.also)) access.also.forEach(getPermission);
  else if (access.also !== undefined && typeof access.also !== 'function') throw new Error('access.also must be a list or a function');
  if (access.owner !== undefined) getPermission(access.owner.orPerm);
  if (access.anyOf !== undefined) {
    if (!Array.isArray(access.anyOf)) throw new Error('access.anyOf must be a list');
    access.anyOf.forEach(getPermission);
  }
  if (access.write !== undefined && typeof access.write !== 'boolean') throw new Error('access.write must be true or false');
}

/**
 * The extra permissions on the same resource: `also`, and the `owner` alternative's permission unless the
 * asker made the row (owner.isOwner). A route without isOwner asks orPerm of everyone (stricter, never looser).
 */
const extraPerms = (access, arg, owns) => [
  ...(typeof access.also === 'function' ? access.also(arg) : access.also ?? []),
  ...(access.owner && !owns ? [access.owner.orPerm] : []),
];

/** Did the asker make this row (play session, bookmark)? Only a route's own owner.isOwner can say so. */
const ownsIt = async (access, arg, context) => typeof access.owner?.isOwner === 'function'
  && Boolean(await access.owner.isOwner({ ...arg, context }));

/**
 * anyCamera and filter (§9.3): a permission refused on the recorder (or the org) is allowed when it holds on
 * anything under it: a recorder of the org (filter only), or a camera (talk, the preview wall, and the lists a
 * handler filters item by item). The `anyOf` permissions count too (a guest's live.view on one camera lists
 * it). Returns the first allow, or null.
 */
function anyBelowAllow(access, ref, context) {
  const tree = context.snap?.tree;
  if (!tree || !ref || (ref.type !== 'recorder' && ref.type !== 'org')) return null;
  const recorder = ref.type === 'recorder'
    ? tree.recorders.find((r) => r.publicId === ref.recorderId || r.id === ref.recorderId) : null;
  if (ref.type === 'recorder' && !recorder) return null;
  const recorders = access.filter && ref.type === 'org'
    ? tree.recorders.map((r) => ({ type: 'recorder', orgId: ref.orgId, recorderId: r.id })) : [];
  const cameras = tree.cameras.filter((c) => !recorder || c.recorderId === recorder.id)
    .map((c) => ({ type: 'camera', orgId: ref.orgId, cameraId: c.id }));
  const perms = [access.perm, ...(access.anyOf ?? [])];
  for (const below of [...recorders, ...cameras]) {
    const allowed = perms.map((perm) => context.can(perm, below)).find((d) => d.allow);
    if (allowed) return allowed;
  }
  return null;
}

/** The main permission's answer, else the first allow among `anyOf` and (anyCamera) the cameras below. */
function firstAllow(access, ref, context) {
  const asked = context.can(access.perm, ref);
  if (asked.allow) return asked;
  const alternative = (access.anyOf ?? []).map((perm) => context.can(perm, ref)).find((d) => d.allow);
  if (alternative) return alternative;
  // NOT_FOUND too: someone with only a camera grant holds nothing on the org or recorder path (can.js). The
  // original answer stands unless something below is allowed, so nothing more is revealed.
  if ((access.anyCamera || access.filter) && BELOW_CODES.has(asked.code)) return anyBelowAllow(access, ref, context) ?? asked;
  return asked;
}

/** The first deny among the permission and its `also`, or the allow of the permission. */
async function decide(access, arg, context) {
  const ref = context.principal.kind === 'legacy' ? null : await resolveResource(access.resource, { ...arg, context });
  const decision = firstAllow(access, ref, context);
  if (!decision.allow) return { decision, ref };
  const owns = access.owner ? await ownsIt(access, arg, context) : false;
  const denied = extraPerms(access, arg, owns).map((perm) => context.can(perm, ref)).find((d) => !d.allow);
  return { decision: denied ?? decision, ref };
}

/** The id an audit row names for a resource. */
function resourceIdOf(ref) {
  if (!ref) return null;
  if (ref.cameraId) return String(ref.cameraId);
  if (ref.cameraNo !== undefined) return `${ref.recorderId}#${ref.cameraNo}`;
  const id = ref.recorderId ?? ref.siteId ?? ref.id ?? ref.orgId ?? null;
  return id === null ? null : String(id);
}

/**
 * Writes the request's audit row (§9.1) when the permission asks for one: every write and the audited reads, of
 * real principals only (the legacy principal has nobody to name). A route whose service writes its own row in
 * the change's transaction says `selfAudit: true`. A failed write is logged, never fails the request.
 */
async function auditRequest(deps, { access, arg, context, ref, outcome, notes = {} }) {
  if (!deps.audit || access.selfAudit || UNNAMED_KINDS.has(context.principal?.kind ?? 'anonymous')) return;
  if (!access.audit && !(access.perm && shouldAudit({ perm: access.perm, principal: context.principal }))) return;
  const action = access.audit ?? access.perm;
  try {
    // In the request's scope (its active org and the resource's): audit.js writes an org row only there.
    await runInScope({ scope: scopeFor(context, null, ref), entitlements: null }, () => deps.audit.write({
      principal: context.principal, orgId: ref?.orgId ?? context.snap?.org.id ?? null, action, outcome,
      resourceType: ref?.type ?? null, resourceId: resourceIdOf(ref), ip: context.ip ?? null,
      userAgent: String(arg.req?.headers?.['user-agent'] ?? '').slice(0, MAX_AGENT_CHARS), requestId: context.requestId,
      ...(Object.keys(notes).length ? { details: { ...notes } } : {}),
    }));
  } catch (err) {
    deps.logger?.error?.(`audit write failed for ${action}: ${err?.code ?? err?.message}`);
  }
}

/**
 * The handler's own words for the audit row (noteAudit): only names and ids, never a body, a password or a
 * recorder's reply. Returns the notes and the function that adds to them.
 */
function auditNotes() {
  const notes = {};
  return { notes, noteAudit: (more) => { Object.assign(notes, more); } };
}

/** Runs a route of another kind than a permission, audited when it names an action (`audit`). */
async function runOther(route, arg, context, deps) {
  const scope = scopeFor(context, null, null);
  if (!route.access.audit) return handleIn(route, arg, context, { scope });
  const { notes, noteAudit } = auditNotes();
  try {
    return await handleIn(route, arg, context, { scope, noteAudit });
  } finally {
    await auditRequest(deps, { access: route.access, arg, context, ref: null, outcome: outcomeOf(arg.res), notes });
  }
}

const outcomeOf = (res) => (!res.headersSent || Number(res.statusCode) >= 400 ? 'failure' : 'success');

/**
 * The request's context, or null once a 429 was sent: a principal source may refuse with RATE_LIMITED (an API
 * key over its 600 requests a minute, identity/api-keys.js), with its Retry-After in seconds.
 */
async function contextOr429(contexts, { req, res }) {
  try {
    return await contexts.forRequest(req);
  } catch (err) {
    if (err?.code !== 'RATE_LIMITED') throw err;
    if (typeof res.setHeader === 'function') res.setHeader('Retry-After', String(Math.max(1, Math.ceil(Number(err.retryAfter) || 1))));
    fail(res, 429, 'Too many requests. Wait a little, then try again.', { code: 'RATE_LIMITED' });
    return null;
  }
}

/**
 * A long-lived answer's principal judged again (§9.4): a fresh context (the policy cache checks the snapshot
 * versions), the same sign-in as before, and the route's own decision re-run. The fresh context with its new
 * decision, or null once the sign-in changed or the route is no longer allowed.
 */
async function rejudge(access, arg, context, deps) {
  const fresh = await Promise.resolve().then(() => deps.contexts.forRequest(arg.req));
  if (ownerKeyOf(fresh) !== ownerKeyOf(context) || fresh.orgRefused || supportDeny(access, fresh.principal)) return null;
  const { decision } = await decide(access, arg, fresh);
  return decision.allow ? Object.freeze({ ...fresh, decision }) : null;
}

/** Runs a permission route: the decision, the handler in its scope, and the audit row either way. */
async function runPerm(route, arg, context, deps) {
  const { access } = route;
  const { decision, ref } = await decide(access, arg, context);
  if (!decision.allow) {
    await auditRequest(deps, { access, arg, context, ref, outcome: 'denied' });
    return sendDeny(arg.res, decision, null);
  }
  const scope = scopeFor(context, access, ref);
  const { notes, noteAudit } = auditNotes();
  try {
    // recheck: a long-lived answer (the alert stream) judges its principal again with fresh rights.
    const recheck = () => rejudge(access, arg, context, deps);
    return await handleIn(route, arg, context, { decision, scope, recheck, noteAudit });
  } finally {
    await auditRequest(deps, { access, arg, context, ref, outcome: outcomeOf(arg.res), notes });
  }
}

/**
 * The flags of §11.3 that keep support sessions off a route: noImpersonation (an impersonating session may
 * not change the user's own sign-in), noSupport (no support session at all).
 */
function supportDeny(access, principal) {
  const support = principal?.support;
  if (!support) return null;
  if (access.noSupport || (access.noImpersonation && support.mode === 'impersonate')) return NO_SUPPORT;
  return null;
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
 * the resource's org (else the active one) when the permission writes, or the route says write: true. The
 * legacy principal's comes with its context (the one org its rows live in).
 * @param {import('./context.js').RequestContext} context @param {{ perm: string, write?: boolean }|null} access
 * @param {import('../policy/tree.js').ResourceRef|null} ref
 * @returns {import('./context.js').DbScope}
 */
function scopeFor(context, access, ref) {
  if (context.scope) return context.scope;
  const active = context.snap?.org.id ?? null;
  const resOrg = ref?.orgId ?? null;
  // A write permission writes; a route with a read permission that changes stored data says write: true.
  const writes = access !== null && (typeof access.write === 'boolean' ? access.write : getPermission(access.perm).isWrite);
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
 * @param {{ contexts: ReturnType<typeof import('./context.js').createRequestContexts>,
 *   audit?: import('../audit/audit.js').Audit|null, logger?: { error: (m: string) => void } }} deps
 * @returns {import('./http-utils.js').Route}
 */
export function withAccess(route, deps) {
  const { contexts } = deps;
  const { access } = route;
  const kind = kindOf(access);
  const handler = async (arg) => {
    const context = await contextOr429(contexts, arg);
    if (!context) return undefined;
    // X-Nvr-Policy (§8.5): the UI reloads its capability document when this changes.
    if (typeof context.policyVersion === 'string' && typeof arg.res.setHeader === 'function' && !arg.res.headersSent) {
      arg.res.setHeader(POLICY_HEADER, context.policyVersion);
    }
    // Who is asking comes first: a feature's state is not told to someone who may not ask at all.
    const denied = kindDeny(kind, context.principal) ?? supportDeny(access, context.principal);
    if (denied) return sendDeny(arg.res, denied, null);
    // X-Nvr-Org named an org out of reach: nothing is told about it.
    if (kind !== 'public' && context.orgRefused) return sendDeny(arg.res, deny('NOT_FOUND'), null);
    const gate = access.feature ? featureGate(context.snap, access.feature) : null;
    if (gate) return sendDeny(arg.res, gate, access.whenOff);
    if (kind !== 'perm') return runOther(route, arg, context, deps);
    return runPerm(route, arg, context, deps);
  };
  return Object.freeze({ ...route, handler });
}

/**
 * @param {import('./http-utils.js').Route[]} routes
 * @param {{ contexts: ReturnType<typeof import('./context.js').createRequestContexts> }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export const guardRoutes = (routes, deps) => routes.map((route) => withAccess(route, deps));
