// An org's entitlements (spec §6.1, layers 1 and 2): for every feature key, is it on, with what limit,
// and why. Pure: the caller passes the org, its overrides, the platform kill switches, the parent's
// entitlements and the clock.
//
//   kill switch -> platform-only -> plan, or an unexpired override -> parent ceiling -> requires

import { FEATURES, FEATURE_KEYS } from './catalogue.js';
import { getPlan } from './plans.js';
import { frozenMap } from '../policy/frozen.js';

/** @typedef {'plan'|'override'|'killswitch'|'platformOnly'|'parent'|'requires'} EntitlementSource */
/**
 * @typedef {Readonly<{ enabled: boolean, limit: number|null, source: EntitlementSource, requires?: string }>}
 *   Entitlement  For a limit, `limit` null means unlimited; a limit that is off has limit 0. Switches: null.
 */
/** @typedef {ReadonlyMap<string, Entitlement>} Entitlements */
/**
 * @typedef {{ featureKey: string, enabled: boolean, limitValue?: number|null,
 *   expiresAt?: number|string|Date|null }} Override  limitValue: null = unlimited, undefined = the plan's
 */
/** @typedef {{ id: string, kind: string, planKey: string, parentOrgId?: string|null }} OrgInfo */

/**
 * @param {{
 *   org: OrgInfo,
 *   now: number,
 *   planFeatures?: ReadonlyMap<string, { enabled: boolean, limit: number|null }>,
 *   overrides?: Iterable<Override>,
 *   switchedOff?: Iterable<string>,
 *   parent?: Entitlements|null,
 * }} input  planFeatures: a custom plan's values (default: the built-in plan named by org.planKey).
 *   switchedOff: feature keys whose platform kill switch is off. parent: required for a child org.
 * @returns {Entitlements}
 */
export function computeEntitlements({ org, now, planFeatures, overrides = [], switchedOff = [], parent = null }) {
  if (!org || typeof org.kind !== 'string') throw new TypeError('entitlements: org is required');
  if (!Number.isFinite(now)) throw new TypeError('entitlements: now must be a finite number (ms)');
  if (org.parentOrgId && !parent) throw new Error('entitlements: a child org needs its parent\'s entitlements');

  const ctx = {
    org,
    parent: org.parentOrgId ? parent : null,
    plan: planFeatures ?? getPlan(org.planKey)?.features ?? new Map(),
    overrides: activeOverrides(overrides, now),
    off: new Set(switchedOff),
    memo: new Map(),
  };
  return frozenMap(FEATURE_KEYS.map((key) => [key, resolve(ctx, key, new Set())]));
}

/**
 * A limit value as the engine may use it: null is unlimited; a finite number >= 0 is itself; anything
 * else (NaN, Infinity, a negative number, a string) is 0, so a bad value never opens a limit.
 * @param {unknown} value
 * @returns {number|null}
 */
export function cleanLimit(value) {
  if (value === null) return null;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * The deny code for a feature that is off, or null when it is on.
 * @param {Entitlement|undefined} entitlement
 * @returns {'FEATURE_DISABLED_PLATFORM'|'PARENT_CEILING'|'NOT_IN_PLAN'|null}
 */
export function featureDenyCode(entitlement) {
  if (entitlement?.enabled) return null;
  if (entitlement?.source === 'killswitch') return 'FEATURE_DISABLED_PLATFORM';
  if (entitlement?.source === 'parent') return 'PARENT_CEILING';
  return 'NOT_IN_PLAN';
}

function activeOverrides(overrides, now) {
  const byKey = new Map();
  for (const o of overrides) {
    if (!o || !Object.hasOwn(FEATURES, o.featureKey) || byKey.has(o.featureKey)) continue;
    if (isExpired(o.expiresAt, now)) continue;
    byKey.set(o.featureKey, o);
  }
  return byKey;
}

function isExpired(expiresAt, now) {
  if (expiresAt === null || expiresAt === undefined) return false;
  const ms = expiresAt instanceof Date ? expiresAt.getTime()
    : typeof expiresAt === 'string' ? Date.parse(expiresAt) : expiresAt;
  // An expiry we cannot read counts as passed: the override lapses back to the plan.
  return !Number.isFinite(ms) || ms <= now;
}

function resolve(ctx, key, visiting) {
  const cached = ctx.memo.get(key);
  if (cached) return cached;
  const result = evaluate(ctx, key, visiting);
  ctx.memo.set(key, result);
  return result;
}

function off(feature, source, extra = {}) {
  return Object.freeze({ enabled: false, limit: feature.kind === 'limit' ? 0 : null, source, ...extra });
}

function evaluate(ctx, key, visiting) {
  const feature = FEATURES[key];
  if (ctx.off.has(key)) return off(feature, 'killswitch');
  if (feature.platformOnly && ctx.org.kind !== 'platform') return off(feature, 'platformOnly');

  const value = baseValue(ctx, feature);
  if (!value.enabled) return off(feature, value.source);

  if (ctx.parent && !ctx.parent.get(key)?.enabled) return off(feature, 'parent');

  const nextVisiting = new Set(visiting).add(key);
  for (const r of feature.requires) {
    // A cycle cannot pass the catalogue tests; if one ever appears, it fails closed.
    if (nextVisiting.has(r) || !resolve(ctx, r, nextVisiting).enabled) return off(feature, 'requires', { requires: r });
  }
  return Object.freeze(value);
}

function baseValue(ctx, feature) {
  const planValue = ctx.plan.get(feature.key);
  // A limit missing from the plan is 0 (nothing allowed); null in the plan means unlimited.
  const planLimit = feature.kind !== 'limit' ? null : planValue?.limit === undefined ? 0 : cleanLimit(planValue.limit);
  const o = ctx.overrides.get(feature.key);
  if (o) {
    const limit = feature.kind !== 'limit' ? null : o.limitValue === undefined ? planLimit : cleanLimit(o.limitValue);
    return { enabled: o.enabled === true, limit, source: 'override' };
  }
  return { enabled: planValue?.enabled === true, limit: planLimit, source: 'plan' };
}
