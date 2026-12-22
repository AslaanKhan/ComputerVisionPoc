// The request context (user-management spec §9.1): who is asking (the principal), the org and policy
// snapshot they are judged against, the request's address and id, and (in access.js) the database scope.
//
// NVR_APP_AUTH=off (spec §9.2): every request is the legacy principal on the legacy snapshot. Its database
// scope is the one org today's data lives in (`legacyOrgId`, the top-level org in Postgres mode).
// NVR_APP_AUTH=required: the principal comes from, in order,
//   - the composition root's principal sources (`auth.sources`): API keys (a bearer header, identity lane B
//     T7.3) and guest sessions (share links, T6.6), each giving its principal and its one org;
//   - the session cookie (src/identity/sessions.js):
//       a live user session -> { kind: 'user', userId, sessionId, authAt, amr, staff?, support? };
//       a 'setup' session (a password sign-in that may only set up 2FA) -> { kind: 'setup', … };
//       nothing usable -> { kind: 'anonymous' } (access.js answers 401 UNAUTHENTICATED).
// The org: the X-Nvr-Org header when the principal reaches that org (else every route but a public one
// answers 404), or the session's active org; a live support session pins it to the session's org, and an
// impersonation reads the target's rights (snapshotUserOf). The snapshot comes from the policy cache
// (src/policy/cache.js) and can() is the real one; without an org only platform permissions can pass.
import { randomUUID } from 'node:crypto';
import { can } from '../policy/can.js';
import { deny } from '../policy/decision.js';
import { getPermission } from '../policy/permissions.js';
import { snapshotUserOf, supportSessionFor } from '../policy/rights.js';
import { legacyPolicyVersion, policyVersion } from '../policy/capabilities.js';
import { legacySnapshot } from './legacy-snapshot.js';
import { clientIp } from './client-ip.js';
import { twoFactorGate } from './two-factor-gate.js';

/** @type {Readonly<import('../policy/can.js').Principal>} The local admin of JSON mode and auth off. */
export const LEGACY_PRINCIPAL = Object.freeze({ kind: 'legacy' });
/** Nobody signed in (auth required). */
export const ANONYMOUS = Object.freeze({ kind: 'anonymous' });
/** The header that picks the org of one request (§9.1). */
export const ORG_HEADER = 'x-nvr-org';
/** X-Nvr-Policy while there is no org to judge in (a staff member without one, or nobody signed in). */
export const NO_ORG_POLICY = '0000000000000000';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const JUDGED_KINDS = Object.freeze(new Set(['user', 'apiKey', 'guest']));

/**
 * @typedef {import('../policy/can.js').Principal|{ kind: 'anonymous'|'setup', userId?: string, sessionId?: string }} AnyPrincipal
 * @typedef {Readonly<{ orgIds: string[], writeOrgId: string|null, userId: string|null, requestId: string }>} DbScope
 * @typedef {Readonly<{ principal: AnyPrincipal, snap: import('../policy/can.js').PolicySnapshot|null,
 *   ip: string, requestId: string, now: number, policyCtx: import('../policy/can.js').PolicyContext,
 *   policyVersion: string, versions: import('../policy/snapshot-build.js').SnapshotVersions|null,
 *   session?: import('../identity/sessions.js').Session|null, orgRefused?: boolean, scope?: DbScope,
 *   can: (perm: string, res: import('../policy/tree.js').ResourceRef|null) => import('../policy/decision.js').Decision }>}
 *   RequestContext  snap: null when there is no org; orgRefused: X-Nvr-Org named an org the principal does
 *   not reach; scope: set here only for the legacy principal (access.js derives it from the decision)
 * @typedef {{ principal: AnyPrincipal, orgId: string|null, principalKey: string, snapshotUserId: string|null,
 *   session?: object|null }} Found  principalKey: the policy cache's key ('user:<id>', 'support:<id>', 'key:<id>',
 *   'link:<id>'); snapshotUserId: whose org rights the snapshot reads (null for API keys and guests)
 * @typedef {(req: import('node:http').IncomingMessage, now: number, ip: string) => Promise<Found|null>} PrincipalSource
 *   ip: the client's address after proxy trust (an API key records where it was last used).
 * @typedef {{ cache: { getBuilt: (input: { principalKey: string, orgId: string, userId: string|null }) =>
 *     Promise<{ snapshot: import('../policy/can.js').PolicySnapshot, versions: import('../policy/snapshot-build.js').SnapshotVersions }> },
 *   staffOf: (userId: string) => Promise<import('../policy/platform.js').StaffScope|undefined>,
 *   supportOf?: (supportSessionId: string, now: number) => Promise<import('../policy/can.js').Principal['support']|null> }} PolicyDeps
 * @typedef {{ sessions: { lookup: (token: string|null) => Promise<import('../identity/sessions.js').Session|null> },
 *   cookies: { sessionToken: (req: import('node:http').IncomingMessage) => string|null },
 *   totpForPasskey?: boolean, policy: PolicyDeps, sources?: PrincipalSource[] }} AuthDeps
 */

/** A user's principal from a live session: staff scope and support session added. */
async function userFound(session, policy, at) {
  const base = { userId: session.userId, sessionId: session.id, authAt: session.authAt, amr: session.amr };
  if (session.kind === 'setup') return { principal: { kind: 'setup', ...base }, orgId: null, principalKey: '', snapshotUserId: null, session };
  const [staff, support] = await Promise.all([
    policy.staffOf(session.userId),
    session.supportSessionId && policy.supportOf ? policy.supportOf(session.supportSessionId, at) : null,
  ]);
  const principal = { kind: 'user', ...base, ...(staff ? { staff } : {}), ...(support ? { support } : {}) };
  return {
    principal, session, orgId: support ? support.orgId : session.activeOrgId,
    principalKey: support ? `support:${support.id}` : `user:${session.userId}`, snapshotUserId: snapshotUserOf(principal),
  };
}

/** Does the principal reach the snapshot's org at all (for X-Nvr-Org)? Nothing else is told. */
function reaches(found, snap, ctx) {
  const { principal } = found;
  if (principal.kind !== 'user') return snap.org.id === found.orgId;
  // A support session stays in its own org: X-Nvr-Org never moves it, not even to an org the staff member (or,
  // impersonating, the target) belongs to.
  if (principal.support) return snap.org.id === principal.support.orgId && Boolean(supportSessionFor(principal, ctx, snap));
  return snap.membership?.status === 'active' || (snap.grants?.length ?? 0) > 0;
}

/**
 * can() for this request: org permissions need an org; a platform permission is judged on the snapshot only
 * when it names a resource there (platform-wide actions are asked without one).
 */
function judgeFor(principal, snap, policyCtx) {
  if (!JUDGED_KINDS.has(principal.kind)) return () => deny('PERMISSION_DENIED');
  return (perm, res) => {
    const platform = getPermission(perm).scope === 'platform';
    if (!snap && !platform) return deny('NOT_FOUND');
    return can(/** @type {any} */ (principal), perm, res, policyCtx, platform && !res ? null : snap);
  };
}

/** can() while the org is refused for want of a second factor: its permissions say so; platform ones stand. */
const mfaRefusing = (judge) => (perm, res) => (getPermission(perm).scope === 'platform' ? judge(perm, res) : deny('MFA_SETUP_REQUIRED'));

/**
 * @param {{ features?: import('./legacy-snapshot.js').LegacyFlags, now?: () => number,
 *   newRequestId?: () => string, ipOf?: (req: import('node:http').IncomingMessage) => string,
 *   auth?: AuthDeps|null, legacyOrgId?: string|null }} opts
 *   features: today's server flags (spec §9.2); ipOf: the client's address (client-ip.js; by default the
 *   socket's, as when no proxy is trusted); auth: given only when NVR_APP_AUTH=required; legacyOrgId: the org
 *   the legacy principal's rows live in (Postgres mode with auth off; null in JSON mode)
 * @returns {{ snapshot: import('../policy/can.js').PolicySnapshot, authRequired: boolean,
 *   forRequest: (req: import('node:http').IncomingMessage) => RequestContext|Promise<RequestContext> }}
 *   forRequest is synchronous with auth off, and returns a promise with auth required
 */
export function createRequestContexts({ features = {}, now = Date.now, newRequestId = randomUUID, ipOf = (req) => clientIp(req), auth = null, legacyOrgId = null } = {}) {
  if (auth && !auth.policy?.cache) throw new TypeError('auth needs the policy cache (src/policy/cache.js)');
  const snapshot = legacySnapshot({ ...features, now: now() });
  const legacyVersion = legacyPolicyVersion(snapshot);
  const totpForPasskey = auth?.totpForPasskey === true;
  const base = (req) => {
    const at = now();
    const ip = ipOf(req);
    const requestId = newRequestId();
    return { now: at, ip, requestId, policyCtx: Object.freeze({ now: at, ip, requestId, totpForPasskey }) };
  };
  const legacyFor = (req) => {
    const b = base(req);
    const scope = Object.freeze({ orgIds: Object.freeze(legacyOrgId ? [legacyOrgId] : []), writeOrgId: legacyOrgId, userId: null, requestId: b.requestId });
    return Object.freeze({
      principal: LEGACY_PRINCIPAL, snap: snapshot, ...b, policyVersion: legacyVersion, versions: null, scope,
      can: (perm, res) => can(LEGACY_PRINCIPAL, perm, res, b.policyCtx, snapshot),
    });
  };

  const findPrincipal = async (req, at) => {
    for (const source of auth.sources ?? []) {
      const found = await source(req, at, ipOf(req));
      if (found) return found;
    }
    const session = await auth.sessions.lookup(auth.cookies.sessionToken(req));
    return session ? userFound(session, auth.policy, at) : { principal: ANONYMOUS, orgId: null, principalKey: '', snapshotUserId: null, session: null };
  };

  /** The snapshot of the org this request acts in, or null; refused when X-Nvr-Org names one out of reach. */
  const orgSnapshot = async (req, found, b) => {
    if (!JUDGED_KINDS.has(found.principal.kind)) return { built: null, refused: false };
    const asked = req.headers?.[ORG_HEADER];
    if (asked !== undefined && (typeof asked !== 'string' || !UUID_RE.test(asked))) return { built: null, refused: true };
    const orgId = asked ?? found.orgId;
    if (!orgId) return { built: null, refused: false };
    const built = await auth.policy.cache.getBuilt({ principalKey: found.principalKey, orgId, userId: found.snapshotUserId })
      .catch((err) => { if (err?.code === 'NOT_FOUND') return null; throw err; });
    if (asked === undefined || orgId === found.orgId) return { built, refused: asked !== undefined && !built };
    return built && reaches(found, built.snapshot, b.policyCtx) ? { built, refused: false } : { built: null, refused: true };
  };

  const signedInFor = async (req) => {
    const b = base(req);
    const found = await findPrincipal(req, b.now);
    const { built: asBuilt, refused } = await orgSnapshot(req, found, b);
    // The org requires 2FA and this session has no second factor (two-factor-gate.js): a member is a setup
    // session here; anyone else gets no org to act in, and the org's permissions answer MFA_SETUP_REQUIRED.
    const gate = twoFactorGate(found.principal, asBuilt?.snapshot ?? null);
    const built = gate ? null : asBuilt;
    const { userId, sessionId, authAt, amr } = found.principal;
    const principal = Object.freeze(gate === 'setup' ? { kind: 'setup', userId, sessionId, authAt, amr } : found.principal);
    const snap = built?.snapshot ?? null;
    const judge = judgeFor(principal, snap, b.policyCtx);
    return Object.freeze({
      principal, session: found.session ?? null, snap, versions: built?.versions ?? null, ...b,
      policyVersion: built ? policyVersion(built.versions) : NO_ORG_POLICY, orgRefused: refused,
      can: gate === 'refuse' ? mfaRefusing(judge) : judge,
    });
  };
  return Object.freeze({ snapshot, authRequired: Boolean(auth), forRequest: auth ? signedInFor : legacyFor });
}
