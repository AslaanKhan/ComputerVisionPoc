// The policy engine (spec §8): can(principal, perm, resource, ctx, snapshot) -> Decision. Pure and
// synchronous: it reads only its arguments, so it is cheap to call per camera and easy to test.
//
// Layers: (1+2) the feature, judged on the org that owns the resource; (3) the person's rights there,
// from membership and grants, inherited down org -> site -> recorder -> camera; then the obligations.
// There are no deny rules: the union of every active source is the answer. Anything not granted is denied.

import { getPermission } from './permissions.js';
import { allow, deny } from './decision.js';
import { featureDenyCode } from '../features/entitlements.js';
import { userSources } from './rights.js';
import { evaluateSource } from './constraints.js';

const DAY_MS = 86400e3;

/**
 * @typedef {{
 *   kind: 'legacy'|'user'|'guest'|'apiKey', userId?: string, sessionId?: string, authAt?: number,
 *   amr?: string[],
 * }} Principal
 */
/** @typedef {{ now: number, ip?: string, requestId?: string }} PolicyContext */
/**
 * @typedef {{
 *   org: { id: string, kind: string, status: string, parentOrgId?: string|null,
 *          security?: { ipAllowlist?: string[] } },
 *   entitlements: import('../features/entitlements.js').Entitlements,
 *   tree?: import('./tree.js').ResourceTree,
 *   membership?: { userId: string, status: string, perms: ReadonlySet<string> } | null,
 *   groupIds?: ReadonlySet<string>,
 *   grants?: readonly import('./rights.js').Grant[],
 *   subjectOrgPerms?: ReadonlyMap<string, ReadonlySet<string>>,
 * }} PolicySnapshot
 */

/**
 * @param {Principal} principal
 * @param {string} perm
 * @param {import('./tree.js').ResourceRef | null} res
 * @param {PolicyContext} ctx
 * @param {PolicySnapshot} snap
 * @returns {import('./decision.js').Decision}
 */
export function can(principal, perm, res, ctx, snap) {
  const P = getPermission(perm);
  assertInputs(principal, ctx, snap);

  // JSON mode or auth off (§9.2): every permission, features from the env flags, no obligations.
  if (principal.kind === 'legacy') return checkFeature(snap, P.feature) ?? allow();
  if (snap.org.status === 'suspended') return deny('ORG_SUSPENDED');
  if (P.scope === 'platform') return deny('PERMISSION_DENIED');

  const path = snap.tree?.pathOf(res) ?? null;
  if (!path) return deny('NOT_FOUND');

  const sources = collectSources(principal, path, snap)
    .map((s) => ({ ...s, state: evaluateSource(s, ctx, snap) }));
  const active = sources.filter((s) => s.state.active);
  // Sees nothing here (now): don't reveal that it exists, nor what the org's plan holds.
  if (active.length === 0) return deny('NOT_FOUND');

  const featureDenied = checkFeature(snap, P.feature);
  if (featureDenied) return featureDenied;

  const granting = active.filter((s) => s.perms.has(perm));
  if (granting.length === 0) {
    // e.g. OUTSIDE_SCHEDULE when a grant for this permission exists but is asleep now.
    const sleeping = sources.find((s) => !s.state.active && s.perms.has(perm));
    return deny(sleeping?.state.code ?? 'PERMISSION_DENIED');
  }

  return allow(obligationsFor(granting, ctx, snap));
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
  const e = snap.entitlements.get(featureKey);
  const code = featureDenyCode(e);
  return code ? deny(code, { feature: featureKey }) : null;
}

function assertInputs(principal, ctx, snap) {
  if (!principal || typeof principal.kind !== 'string') throw new TypeError('can: principal is required');
  if (!ctx || !Number.isFinite(ctx.now)) throw new TypeError('can: ctx.now must be a finite number (ms)');
  if (!snap || !snap.org || !snap.entitlements) throw new TypeError('can: a policy snapshot is required');
}

function collectSources(principal, path, snap) {
  if (principal.kind === 'user' && principal.userId) return userSources(principal.userId, path, snap);
  return [];
}

// Union semantics: the most generous active source wins, then the plan caps it.
function obligationsFor(granting, ctx, snap) {
  const planDays = snap.entitlements.get('limit.playbackDays');
  const planMax = planDays?.enabled ? planDays.limit ?? Infinity : 0;
  const grantMax = Math.max(...granting.map((s) => s.state.playbackMaxDays ?? Infinity));
  const maxDays = Math.min(planMax, grantMax);
  // The right lapses when the last source holding it lapses; one open-ended source keeps it open.
  const untils = granting.map((s) => s.state.until);
  const until = untils.includes(null) ? null : Math.max(...untils);
  return { playbackFrom: maxDays === Infinity ? null : ctx.now - maxDays * DAY_MS, until, readOnly: false };
}
