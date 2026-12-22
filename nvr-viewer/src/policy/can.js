// The policy engine (spec §8): can(principal, perm, resource, ctx, snapshot) -> Decision. Pure and
// synchronous: it reads only its arguments, so it is cheap to call per camera and easy to test.
//
// Layers: (1+2) the feature, judged on the org that owns the resource; (3) the person's rights there,
// from membership, grants, a staff "enter" session, an API key or a guest link, inherited down
// org -> site -> recorder -> camera; then the support masks, step-up and the obligations.
// There are no deny rules: the union of every active source is the answer. Anything not granted is denied.

import { getPermission } from './permissions.js';
import { allow, deny } from './decision.js';
import { cleanLimit, featureDenyCode } from '../features/entitlements.js';
import { collectSources, isIntegratorEntry, isPlatformSession, supportSessionFor } from './rights.js';
import { evaluateSource, orgIpCode, toMs } from './constraints.js';
import { isFreshAuth, platformCan, platformCanForOrg, staffHolds } from './platform.js';
import { getPlatformRole } from './roles.js';

const DAY_MS = 86400e3;
/**
 * When several sleeping grants hold the asked permission, the reason closest to working now is given:
 * a grant refused only for the network would work at once from an allowed one; a schedule comes back by
 * itself; a validity window may never come back.
 */
const SLEEP_REASON_ORDER = Object.freeze(['IP_NOT_ALLOWED', 'OUTSIDE_SCHEDULE', 'OUTSIDE_VALIDITY']);
/** The feature an API key or guest link principal needs, on top of the permission's own. */
const PRINCIPAL_FEATURE = Object.freeze({ apiKey: 'api.keys', guest: 'sharing.guestLinks' });

/**
 * @typedef {{
 *   kind: 'legacy'|'user'|'guest'|'apiKey', userId?: string, sessionId?: string, authAt?: number,
 *   amr?: string[],
 *   support?: { id: string, orgId: string, mode: 'enter'|'impersonate', staffUserId: string,
 *               targetUserId?: string, writeAllowed: boolean, expiresAt: number, breakGlass: boolean,
 *               via?: 'platform'|'integrator', parentOrgId?: string, parentPerms?: ReadonlySet<string> },
 *   staff?: import('./platform.js').StaffScope,
 *   apiKey?: { id: string, orgId: string, scopes: ReadonlySet<string>, siteIds?: string[], expiresAt?: number },
 *   shareLink?: { id: string, orgId: string, kind: 'camera'|'view'|'clip'|'evidence',
 *                 resource?: import('./tree.js').ResourceRef,
 *                 resources?: import('./tree.js').ResourceRef[], perms: ReadonlySet<string>,
 *                 validFrom?: number, validUntil?: number, ipAllow?: string[]|null,
 *                 playbackFrom?: number, playbackTo?: number },
 * }} Principal  support.orgId: the org the support session is for (it gives nothing anywhere else).
 */
/**
 * @typedef {{ now: number, ip?: string, requestId?: string, totpForPasskey?: boolean }} PolicyContext
 *   totpForPasskey: accept a TOTP step-up where a passkey is required (config flag; see platform.js)
 */
/**
 * @typedef {{
 *   org: { id: string, kind: string, status: string, parentOrgId?: string|null,
 *          security?: { ipAllowlist?: string[]|null } },
 *   entitlements: import('../features/entitlements.js').Entitlements,
 *   tree?: import('./tree.js').ResourceTree,
 *   membership?: { userId: string, status: string, perms: ReadonlySet<string> } | null,
 *   groupIds?: ReadonlySet<string>,
 *   grants?: readonly import('./rights.js').Grant[],
 *   subjectOrgPerms?: ReadonlyMap<string, ReadonlySet<string>>,
 * }} PolicySnapshot  For an impersonation, membership, groups and grants are the target user's.
 */

/**
 * @param {Principal} principal
 * @param {string} perm
 * @param {import('./tree.js').ResourceRef | null} res
 * @param {PolicyContext} ctx
 * @param {PolicySnapshot | null} snap  null only for a platform-wide permission asked without a resource
 * @returns {import('./decision.js').Decision}
 */
export function can(principal, perm, res, ctx, snap) {
  const P = getPermission(perm);
  assertInputs(principal, ctx, snap, P.scope === 'platform');

  // JSON mode or auth off (§9.2): every permission, features from the env flags, no obligations.
  if (principal.kind === 'legacy') return checkFeature(snap, P.feature) ?? allow();
  // Before any org status check: staff must be able to restore a suspended org.
  if (P.scope === 'platform') return platformDecision(principal, perm, res, ctx, snap);

  // Outside the org's IP list nothing else is told: not whether the resource exists, nor the plan. Only
  // staff entering the org are exempt (§11.2); an impersonation is judged as its target.
  const session = supportSessionFor(principal, ctx, snap);
  if (!(isPlatformSession(session) && session.mode === 'enter') && orgIpCode(snap.org, ctx.ip)) {
    return deny('IP_NOT_ALLOWED');
  }
  const path = snap.tree?.pathOf(res) ?? null;
  if (!path) return deny('NOT_FOUND');

  const sources = collectSources(principal, path, ctx, snap)
    .map((s) => ({ ...s, state: evaluateSource(s, ctx, snap) }))
    .filter((s) => !s.state.gone);
  // Holds nothing here, not even a sleeping grant: don't reveal that it exists, nor the org's plan.
  if (sources.length === 0) return deny('NOT_FOUND');
  // Only an active org lets its own people act; staff in a live support session in scope still can.
  if (snap.org.status !== 'active' && !isPlatformSession(session)) return deny('ORG_SUSPENDED');
  // Everything they hold here is asleep: their own reason if one holds the permission, else nothing. The
  // feature layer is not reached, so the plan is not told either.
  if (!sources.some((s) => s.state.active)) return deny(sleepingReason(sources, perm) ?? 'NOT_FOUND');

  const featureDenied = checkFeature(snap, PRINCIPAL_FEATURE[principal.kind] ?? null) ?? checkFeature(snap, P.feature);
  if (featureDenied) return featureDenied;

  const granting = sources.filter((s) => s.state.active && s.perms.has(perm));
  // Their own grant for this permission is asleep: tell them why (it reveals nothing they don't hold).
  if (granting.length === 0) return deny(sleepingReason(sources, perm) ?? 'PERMISSION_DENIED');

  return modeDenial(principal, P, ctx) ?? allow(obligationsFor(principal, granting, ctx, snap));
}

/**
 * A feature gate on its own (layers 1 and 2): null when the feature is on, else the deny decision.
 * Routes use it for features that are not tied to a permission (e.g. `tools.rpcConsole`).
 * @param {PolicySnapshot} snap
 * @param {string|null} featureKey
 * @returns {import('./decision.js').Deny | null}
 */
export function checkFeature(snap, featureKey) {
  if (!featureKey) return null;
  const code = featureDenyCode(snap.entitlements.get(featureKey));
  return code ? deny(code, { feature: featureKey }) : null;
}

function assertInputs(principal, ctx, snap, isPlatform) {
  if (!principal || typeof principal.kind !== 'string') throw new TypeError('can: principal is required');
  if (!ctx || !Number.isFinite(ctx.now)) throw new TypeError('can: ctx.now must be a finite number (ms)');
  if (isPlatform && snap === null) return;
  if (!snap || !snap.org || !snap.entitlements) throw new TypeError('can: a policy snapshot is required');
}

// A platform permission. With a snapshot it acts on that org: the staff scope must cover it, and a
// resource must be in it. Without one it is platform-wide, so a resource makes no sense: refused.
function platformDecision(principal, perm, res, ctx, snap) {
  if (!snap) return res ? deny('PERMISSION_DENIED') : platformCan(principal, perm, ctx);
  const decision = platformCanForOrg(principal, perm, snap.org, ctx);
  if (!decision.allow || !res) return decision;
  const known = res.orgId === snap.org.id && (!snap.tree || snap.tree.pathOf(res) !== null);
  return known ? decision : deny('NOT_FOUND');
}

function sleepingReason(sources, perm) {
  const codes = new Set(sources.filter((s) => !s.state.active && s.perms.has(perm)).map((s) => s.state.code));
  return SLEEP_REASON_ORDER.find((code) => codes.has(code)) ?? null;
}

/**
 * May this support session write (§11.2, §11.3)? Only when elevated, and only while the staff record and
 * its role both still hold the elevation permission: platform.impersonate.write for an impersonation (Super
 * Admin only), platform.orgs.enter.write for an enter session, never for a role that enters read-only.
 * Exported for the capability document.
 * @param {Principal} principal
 * @returns {boolean}
 */
export function supportWrites(principal) {
  const { support, staff } = principal;
  if (!support?.writeAllowed) return false;
  // An integrator's people: elevated, and still holding customers.manage in the parent.
  if (isIntegratorEntry(support)) return Boolean(support.parentPerms?.has?.('customers.manage'));
  if (support.mode === 'impersonate') return staffHolds(staff, 'platform.impersonate.write');
  if (support.mode !== 'enter' || getPlatformRole(staff?.roleKey)?.enterReadOnly !== false) return false;
  return staffHolds(staff, 'platform.orgs.enter.write');
}

// Steps 3 and 4: support masks, then step-up for sensitive permissions.
function modeDenial(principal, P, ctx) {
  const support = principal.support;
  if (support && P.isWrite && !supportWrites(principal)) return deny('SUPPORT_READ_ONLY');
  if (!P.isSensitive) return null;
  // Never while impersonating; never for API keys or guests, who cannot sign in again.
  if (support?.mode === 'impersonate' || principal.kind !== 'user') return deny('PERMISSION_DENIED');
  return isFreshAuth(principal, ctx.now) ? null : deny('STEP_UP_REQUIRED');
}

// Step 5. Union semantics: the most generous active source wins, then the plan caps it.
function obligationsFor(principal, granting, ctx, snap) {
  const planDays = snap.entitlements.get('limit.playbackDays');
  const planMax = planDays?.enabled ? cleanLimit(planDays.limit ?? null) ?? Infinity : 0;
  const grantMax = Math.max(...granting.map((s) => s.state.playbackMaxDays ?? Infinity));
  const maxDays = Math.min(planMax, grantMax);
  let playbackFrom = maxDays === Infinity ? null : ctx.now - maxDays * DAY_MS;

  // The right lapses when the last source holding it lapses; one open-ended source keeps it open.
  const untils = granting.map((s) => s.state.until);
  let until = untils.includes(null) ? null : Math.max(...untils);
  const support = principal.support;
  if (support) until = until === null ? support.expiresAt : Math.min(until, support.expiresAt);

  const link = principal.kind === 'guest' ? principal.shareLink : null;
  const linkFrom = linkTime(link?.playbackFrom, ctx.now);
  if (linkFrom !== null) playbackFrom = playbackFrom === null ? linkFrom : Math.max(playbackFrom, linkFrom);
  const obligations = { playbackFrom, until, readOnly: Boolean(support) && !supportWrites(principal) };
  const linkTo = linkTime(link?.playbackTo, 0);
  return linkTo === null ? obligations : { ...obligations, playbackTo: linkTo };
}

// A guest link's stretch of recordings. An unreadable bound shuts the stretch: `from` becomes now and
// `to` the epoch, so no recording falls inside it.
function linkTime(value, ifUnreadable) {
  if (value === undefined || value === null) return null;
  const ms = toMs(value);
  return Number.isFinite(ms) ? ms : ifUnreadable;
}
