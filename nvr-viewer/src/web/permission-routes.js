// The catalogues the settings pages read (spec §12.3, §12.9). Signed in, no permission needed.
//   GET /api/permissions -> [{key, level, feature, write, sensitive, entitled, description}]
//       org permissions only; entitled: the feature is on for the active org (always, for one with no feature).
//       Left out: a platform-only feature's permissions outside the platform org (as for /api/features), and
//       those of a feature this server does not run (src/features/server-off.js: the AI lab unless NVR_APP_LAB=1).
//   GET /api/features    -> [{key, kind, category, name, description, requires, requiredBy, unit}]
//       platform-only features are left out for any org but the platform org
import { ok } from './http-utils.js';
import { SIGNED_IN } from './access-constants.js';
import { pathOf } from './org-route-kit.js';
import { PERMISSIONS, ORG_PERMISSION_KEYS } from '../policy/permissions.js';
import { FEATURES, FEATURE_KEYS } from '../features/catalogue.js';
import { checkFeature } from '../policy/can.js';

/** Whether the active org has the permission's feature (no org: nothing is entitled). */
const entitledIn = (snap, feature) => Boolean(snap) && (feature === null || checkFeature(snap, feature) === null);

/** Whether a permission's feature can mean anything for this org on this server. */
function offeredHere(feature, platform, offHere) {
  if (feature === null) return true;
  if (offHere.has(feature)) return false;
  return platform || !FEATURES[feature]?.platformOnly;
}

/**
 * @param {import('../policy/can.js').PolicySnapshot|null} snap
 * @param {{ offHere?: ReadonlySet<string> }} [options]  offHere: features this server does not run
 */
export function permissionCatalogue(snap, { offHere = new Set() } = {}) {
  const platform = snap?.org?.kind === 'platform';
  return ORG_PERMISSION_KEYS.filter((key) => offeredHere(PERMISSIONS[key].feature, platform, offHere)).map((key) => {
    const p = PERMISSIONS[key];
    return Object.freeze({ key, level: p.level, feature: p.feature, write: p.isWrite, sensitive: p.isSensitive,
      entitled: entitledIn(snap, p.feature), description: p.description });
  });
}

/** @param {import('../policy/can.js').PolicySnapshot|null} snap */
export function featureCatalogue(snap) {
  const platform = snap?.org?.kind === 'platform';
  return FEATURE_KEYS.map((key) => FEATURES[key]).filter((f) => platform || !f.platformOnly).map((f) => Object.freeze({
    key: f.key, kind: f.kind, category: f.category, name: f.name, description: f.description,
    requires: f.requires, requiredBy: f.requiredBy, unit: f.unit,
  }));
}

/**
 * @param {{ offHere?: ReadonlySet<string> }} [options]  features this server does not run (serverOffFeatures)
 * @returns {import('./http-utils.js').Route[]}
 */
export function permissionRoutes({ offHere = new Set() } = {}) {
  return [
    { method: 'GET', pattern: pathOf('/api/permissions'), access: SIGNED_IN,
      handler: ({ res, context }) => ok(res, permissionCatalogue(context.snap ?? null, { offHere })) },
    { method: 'GET', pattern: pathOf('/api/features'), access: SIGNED_IN,
      handler: ({ res, context }) => ok(res, featureCatalogue(context.snap ?? null)) },
  ];
}
