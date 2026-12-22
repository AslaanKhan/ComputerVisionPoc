// The synthetic policy snapshot of the legacy principal (user-management spec §9.2): JSON mode, or
// Postgres with NVR_APP_AUTH=off. One org (our platform org) on the internal plan, so every
// permission is allowed, with the features that hang on today's server flags taken from them.
// (The task list names src/policy/legacy.js; it lives here because src/policy belongs to the
// policy lane and this only wires the flags in.)
import { computeEntitlements } from '../features/entitlements.js';

/** The org every legacy request acts in. */
const LEGACY_ORG = Object.freeze({ id: 'legacy', kind: 'platform', status: 'active', planKey: 'internal', parentOrgId: null });

/**
 * The server flags that switch a catalogue feature, as the legacy principal reads them. Shared with the
 * JSON → Postgres migration (src/migrate-json/legacy-overrides.js), so the two cannot drift apart.
 * flag: the property of LegacyFlags (and of the app's config); env: the variable it comes from.
 */
export const LEGACY_FLAG_FEATURES = Object.freeze([
  Object.freeze({ flag: 'rpcConsole', env: 'NVR_APP_RPC_CONSOLE', featureKey: 'tools.rpcConsole' }),
  Object.freeze({ flag: 'cpplusWrites', env: 'NVR_APP_CPPLUS_WRITES', featureKey: 'settings.writeCpplus' }),
  // The spec has the lab on; NVR_APP_LAB now hides it from customers, so it follows that flag.
  Object.freeze({ flag: 'lab', env: 'NVR_APP_LAB', featureKey: 'ai.lab' }),
]);

/**
 * @typedef {{ rpcConsole?: boolean, cpplusWrites?: boolean, lab?: boolean }} LegacyFlags
 *   rpcConsole: NVR_APP_RPC_CONSOLE; cpplusWrites: NVR_APP_CPPLUS_WRITES; lab: NVR_APP_LAB
 */

/**
 * @param {LegacyFlags & { now: number }} flags
 * @returns {Readonly<import('../policy/can.js').PolicySnapshot>}
 */
export function legacySnapshot({ now, ...flags }) {
  const overrides = LEGACY_FLAG_FEATURES.map(({ flag, featureKey }) => ({ featureKey, enabled: flags[flag] === true }));
  const entitlements = computeEntitlements({ org: LEGACY_ORG, now, overrides });
  return Object.freeze({ org: LEGACY_ORG, entitlements, membership: null, grants: Object.freeze([]) });
}
