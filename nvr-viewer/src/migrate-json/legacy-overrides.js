// Today's server flags kept for MoreYeahs (coordinator decision, 2026-12-22): the migration must not take
// away what the server does today. For every legacy flag that switches a catalogue feature
// (LEGACY_FLAG_FEATURES, the same list the legacy principal uses), when the flag is on in the
// environment the migration runs with and MoreYeahs' plan has the feature off, the migration writes an
// org override turning it on, with no expiry. Dependent switches go together: what the feature requires
// and the plan has off is turned on as well. Platform-only features (the AI lab, the tools) are never
// given to a customer org: they stay with the platform org.
import { FEATURES } from '../features/catalogue.js';
import { computeEntitlements } from '../features/entitlements.js';
import { requiresClosure } from '../features/dependencies.js';
import { LEGACY_FLAG_FEATURES } from '../web/legacy-snapshot.js';

/** Who set an override when there is no super admin yet (set_by is not null): the nil UUID, "the system". */
export const SYSTEM_SETTER = '00000000-0000-0000-0000-000000000000';

/** @typedef {Readonly<{ featureKey: string, reason: string }>} LegacyOverride */

const reasonOf = (env, now) => `kept from the legacy setting ${env} at migration, ${new Date(now).toISOString().slice(0, 10)}`;

/**
 * The overrides MoreYeahs needs to keep today's flags, requirements first.
 * @param {{ env: Record<string, string|undefined>, planKey: string, now: number }} input
 * @returns {readonly LegacyOverride[]}
 */
export function legacyOverrides({ env, planKey, now }) {
  const plan = computeEntitlements({ org: { id: 'migration', kind: 'business', planKey, parentOrgId: null }, now });
  const out = new Map();
  for (const { env: name, featureKey } of LEGACY_FLAG_FEATURES) {
    if (env[name] !== '1') continue;
    const needed = [...requiresClosure(featureKey)].reverse().concat(featureKey);
    if (needed.some((key) => FEATURES[key].platformOnly)) continue;
    for (const key of needed) {
      if (!plan.get(key)?.enabled && !out.has(key)) out.set(key, Object.freeze({ featureKey: key, reason: reasonOf(name, now) }));
    }
  }
  return Object.freeze([...out.values()]);
}

/**
 * Writes the overrides MoreYeahs needs (in the migration's system transaction). An override already
 * there, e.g. one the platform console set, is kept as it is.
 * @param {import('../db/tx.js').Queryable} q
 * @param {{ orgId: string, setBy: string|null, env: Record<string, string|undefined>, now: number }} input
 * @returns {Promise<string[]>} the feature keys written now
 */
export async function writeLegacyOverrides(q, { orgId, setBy, env, now }) {
  const { plan_key: planKey } = (await q.query('select plan_key from app.orgs where id = $1', [orgId])).rows[0];
  const written = [];
  for (const o of legacyOverrides({ env, planKey, now })) {
    const res = await q.query(`insert into app.org_feature_overrides (org_id, feature_key, enabled, reason, set_by)
      values ($1, $2, true, $3, $4) on conflict do nothing`, [orgId, o.featureKey, o.reason, setBy ?? SYSTEM_SETTER]);
    if (res.rowCount > 0) written.push(o.featureKey);
  }
  return written;
}
