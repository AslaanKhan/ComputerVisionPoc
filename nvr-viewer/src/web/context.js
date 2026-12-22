// The request context (user-management spec §9.1): who is asking (the principal), the policy
// snapshot they are judged against, and the request's address and id.
//
// NVR_APP_AUTH=off (spec §2.2): every request is the legacy principal on the legacy snapshot.
// NVR_APP_AUTH=required: the principal comes from the session cookie (src/identity/sessions.js):
//   - a live user session -> { kind: 'user', userId, sessionId, authAt, amr, staff? };
//   - a 'setup' session (signed in with a password, may only set up 2FA) -> { kind: 'setup', … };
//   - nothing usable -> { kind: 'anonymous' } (access.js answers 401 UNAUTHENTICATED).
// A user is judged by can() on the snapshot of the session's active org, from the policy cache
// (src/policy/cache.js), when the composition root gives one (`policy`). Without it, or while the session
// has no org, the milestone M2 bridge applies: the user acts as the platform org's Owner did before sign-in
// existed (the legacy snapshot decides), and on top of it sensitive permissions need a recent sign-in
// (step-up), the passkey-only ones accepting TOTP while `totpForPasskey` is on
// (NVR_APP_PASSKEY_REQUIRED_STEPUP off: there is no domain for passkeys yet).
import { randomUUID } from 'node:crypto';
import { can } from '../policy/can.js';
import { deny } from '../policy/decision.js';
import { getPermission } from '../policy/permissions.js';
import { isFreshAuth, PASSKEY_PERMS } from '../policy/platform.js';
import { legacyPolicyVersion, policyVersion } from '../policy/capabilities.js';
import { legacySnapshot } from './legacy-snapshot.js';
import { clientIp } from './client-ip.js';

/** @type {Readonly<import('../policy/can.js').Principal>} The local admin of JSON mode and auth off. */
export const LEGACY_PRINCIPAL = Object.freeze({ kind: 'legacy' });
/** Nobody signed in (auth required). */
export const ANONYMOUS = Object.freeze({ kind: 'anonymous' });

/**
 * @typedef {Readonly<{ principal: import('../policy/can.js').Principal|{ kind: 'anonymous'|'setup' },
 *   snap: import('../policy/can.js').PolicySnapshot, ip: string, requestId: string, now: number,
 *   policyCtx: import('../policy/can.js').PolicyContext, policyVersion: string,
 *   versions?: import('../policy/snapshot-build.js').SnapshotVersions|null,
 *   session?: import('../identity/sessions.js').Session|null,
 *   can: (perm: string, res: import('../policy/tree.js').ResourceRef|null) => import('../policy/decision.js').Decision }>}
 *   RequestContext  session: the live session behind the principal (auth required only); versions: the
 *   snapshot's versions when it came from the policy cache (null on the legacy snapshot)
 * @typedef {{ cache: { getBuilt: (input: { principalKey: string, orgId: string, userId: string|null }) =>
 *     Promise<{ snapshot: import('../policy/can.js').PolicySnapshot, versions: import('../policy/snapshot-build.js').SnapshotVersions }> },
 *   staffOf: (userId: string) => Promise<import('../policy/platform.js').StaffScope|undefined> }} PolicyDeps
 * @typedef {{ sessions: { lookup: (token: string|null) => Promise<import('../identity/sessions.js').Session|null> },
 *   cookies: { sessionToken: (req: import('node:http').IncomingMessage) => string|null },
 *   totpForPasskey?: boolean, policy?: PolicyDeps|null }} AuthDeps
 */

/** The principal of a live session (staff scope added by the caller). */
function principalOf(session) {
  if (!session) return ANONYMOUS;
  const base = { userId: session.userId, sessionId: session.id, authAt: session.authAt, amr: session.amr };
  return session.kind === 'setup' ? { kind: 'setup', ...base } : { kind: 'user', ...base };
}

/**
 * The M2 bridge's decision for a signed-in user: the legacy one, then step-up for sensitive permissions.
 * @param {import('../policy/can.js').Principal} principal
 */
export function bridgeCan(principal, perm, policyCtx, snapshot) {
  const legacy = can(LEGACY_PRINCIPAL, perm, null, policyCtx, snapshot);
  if (!legacy.allow || !getPermission(perm).isSensitive) return legacy;
  if (!isFreshAuth(principal, policyCtx.now)) return deny('STEP_UP_REQUIRED');
  if (!PASSKEY_PERMS.has(perm)) return legacy;
  const amr = principal.amr ?? [];
  if (amr.includes('webauthn')) return legacy;
  if (policyCtx.totpForPasskey !== true) return deny('STEP_UP_REQUIRED', { method: 'passkey' });
  return amr.includes('otp') ? legacy : deny('STEP_UP_REQUIRED', { method: 'totp' });
}

/**
 * @param {{ features?: import('./legacy-snapshot.js').LegacyFlags, now?: () => number,
 *   newRequestId?: () => string, ipOf?: (req: import('node:http').IncomingMessage) => string,
 *   auth?: AuthDeps|null }} opts
 *   features: today's server flags (spec §9.2); ipOf: the client's address (client-ip.js; by default
 *   the socket's, as when no proxy is trusted); auth: given only when NVR_APP_AUTH=required
 * @returns {{ snapshot: import('../policy/can.js').PolicySnapshot, authRequired: boolean,
 *   forRequest: (req: import('node:http').IncomingMessage) => RequestContext|Promise<RequestContext> }}
 *   forRequest is synchronous with auth off, and returns a promise with auth required
 */
export function createRequestContexts({ features = {}, now = Date.now, newRequestId = randomUUID, ipOf = (req) => clientIp(req), auth = null } = {}) {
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
    return Object.freeze({
      principal: LEGACY_PRINCIPAL, snap: snapshot, ...b, policyVersion: legacyVersion, versions: null,
      can: (perm, res) => can(LEGACY_PRINCIPAL, perm, res, b.policyCtx, snapshot),
    });
  };

  /** A user with an org, judged by can() on that org's snapshot. */
  const judgedByPolicy = async (session, principal, b) => {
    const { cache, staffOf } = auth.policy;
    const staff = await staffOf(session.userId);
    const full = Object.freeze(staff ? { ...principal, staff } : principal);
    const { snapshot: snap, versions } = await cache.getBuilt({ principalKey: `user:${session.userId}`, orgId: session.activeOrgId, userId: session.userId });
    return Object.freeze({
      principal: full, session, snap, versions, ...b, policyVersion: policyVersion(versions),
      can: (perm, res) => can(full, perm, res, b.policyCtx, snap),
    });
  };

  const signedInFor = async (req) => {
    const session = await auth.sessions.lookup(auth.cookies.sessionToken(req));
    const principal = principalOf(session);
    const b = base(req);
    if (principal.kind === 'user' && auth.policy && session.activeOrgId) return judgedByPolicy(session, principal, b);
    const frozen = Object.freeze(principal);
    const judge = frozen.kind === 'user' ? (perm) => bridgeCan(frozen, perm, b.policyCtx, snapshot) : () => deny('PERMISSION_DENIED');
    return Object.freeze({
      principal: frozen, session, snap: snapshot, versions: null, ...b, policyVersion: legacyVersion, can: (perm) => judge(perm),
    });
  };
  return Object.freeze({ snapshot, authRequired: Boolean(auth), forRequest: auth ? signedInFor : legacyFor });
}
