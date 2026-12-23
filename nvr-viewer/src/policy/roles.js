// Built-in role templates (spec §7.3). Org roles are templates every org can use or copy into custom
// roles; platform roles are held only through platform_staff and carry the rights staff get when they
// "enter" an org (§11.2).

import { ORG_PERMISSION_KEYS, PLATFORM_PERMISSION_KEYS, getPermission } from './permissions.js';
import { frozenSet, ownValue } from './frozen.js';

/** @typedef {Readonly<{ key: string, name: string, scope: 'org', perms: ReadonlySet<string> }>} OrgRole */
/**
 * @typedef {Readonly<{ key: string, name: string, scope: 'platform', platformPerms: ReadonlySet<string>,
 *   enterPerms: ReadonlySet<string>, enterReadOnly: boolean }>} PlatformRole
 *   enterReadOnly: an "enter" session by this role is read-only whatever the session says (no elevation).
 */

const LIVE_ALL = ['live.view', 'live.hd', 'live.lowLatency', 'live.audio'];

const OWNER = ORG_PERMISSION_KEYS;
const ADMIN = ORG_PERMISSION_KEYS.filter((k) => k !== 'org.owner' && k !== 'billing.manage');
const OPERATOR = [
  'recorders.read', ...LIVE_ALL, 'ptz.control', 'talk.use', 'clips.record', 'playback.view', 'previews.view',
  'events.view', 'exports.create', 'exports.read', 'exports.download', 'evidence.create', 'evidence.read',
  'evidence.download', 'bookmarks.read', 'bookmarks.write', 'health.view', 'settings.read', 'alerts.view',
  'views.read', 'views.manage', 'tours.manage', 'members.read', 'recorders.reconnect',
];
const VIEWER = [
  'recorders.read', ...LIVE_ALL, 'playback.view', 'previews.view', 'events.view', 'exports.read',
  'bookmarks.read', 'views.read', 'alerts.view',
];
const GUARD = [
  'recorders.read', 'live.view', 'live.lowLatency', 'live.audio', 'ptz.control', 'talk.use', 'alerts.view',
  'views.read', 'bookmarks.read', 'bookmarks.write', 'playback.view',
];
const INSTALLER = [
  'recorders.read', 'recorders.manage', 'recorders.approveCertificate', 'recorders.reconnect', 'health.view',
  'settings.read', 'settings.write', 'settings.backup', 'settings.restore', 'live.view', 'live.hd',
  'playback.view', 'events.view', 'alerts.view', 'alerts.manage', 'sites.manage',
];
const LIVE_ONLY = ['recorders.read', 'live.view', 'live.audio'];
const LIVE_RECORDINGS = [
  'recorders.read', 'live.view', 'live.hd', 'live.audio', 'playback.view', 'previews.view', 'exports.read',
];

/** The role of a member who has only what is shared with them (grants): it gives nothing across the org. */
export const PLACES_ONLY = 'places_only';

function checkedSet(perms, scope) {
  for (const key of perms) {
    if (getPermission(key).scope !== scope) throw new Error(`role permission ${key} is not ${scope} scope`);
  }
  return frozenSet(perms);
}

/** @returns {OrgRole} */
function orgRole(key, name, perms) {
  return Object.freeze({ key, name, scope: 'org', perms: checkedSet(perms, 'org') });
}

/** @returns {PlatformRole} */
function platformRole(key, name, platformPerms, enterPerms, { enterReadOnly = false } = {}) {
  return Object.freeze({
    key, name, scope: 'platform',
    platformPerms: checkedSet(platformPerms, 'platform'),
    enterPerms: checkedSet(enterPerms, 'org'),
    enterReadOnly,
  });
}

/** @type {Readonly<Record<string, OrgRole>>} */
export const ORG_ROLES = Object.freeze({
  owner: orgRole('owner', 'Owner', OWNER),
  admin: orgRole('admin', 'Admin', ADMIN),
  operator: orgRole('operator', 'Operator', OPERATOR),
  viewer: orgRole('viewer', 'Viewer', VIEWER),
  guard: orgRole('guard', 'Guard', GUARD),
  installer: orgRole('installer', 'Installer', INSTALLER),
  live_only: orgRole('live_only', 'Live only', LIVE_ONLY),
  live_recordings: orgRole('live_recordings', 'Live and recordings', LIVE_RECORDINGS),
  [PLACES_ONLY]: orgRole(PLACES_ONLY, 'Chosen places only', []),
});

// Writing while impersonating stays with Super Admin only (decision 2026-12-22).
const NOT_FOR_PLATFORM_ADMIN = new Set(['platform.staff.manage', 'platform.killSwitch', 'platform.breakGlass',
  'platform.impersonate.write']);

// "Rights when entering an org" (§7.3). Super Admin gets the Owner set: org.owner and billing.manage are
// sensitive, so they still need step-up, which is what the spec's "only with step-up" asks for.
// Billing and the auditor may enter, but only ever read-only (decision 2026-12-22).
/** @type {Readonly<Record<string, PlatformRole>>} */
export const PLATFORM_ROLES = Object.freeze({
  super_admin: platformRole('super_admin', 'Super Admin', PLATFORM_PERMISSION_KEYS, OWNER),
  platform_admin: platformRole('platform_admin', 'Platform Admin',
    PLATFORM_PERMISSION_KEYS.filter((k) => !NOT_FOR_PLATFORM_ADMIN.has(k)), ADMIN),
  support: platformRole('support', 'Support', ['platform.orgs.read', 'platform.orgs.enter',
    'platform.orgs.enter.write', 'platform.impersonate', 'platform.audit.read', 'platform.diagnostics'], OPERATOR),
  billing: platformRole('billing', 'Billing', ['platform.orgs.read', 'platform.orgs.enter', 'platform.billing'],
    ['members.read'], { enterReadOnly: true }),
  auditor: platformRole('auditor', 'Read-only auditor', ['platform.orgs.read', 'platform.orgs.enter',
    'platform.audit.read'], [...VIEWER, 'audit.read'], { enterReadOnly: true }),
});

/**
 * @param {string} key
 * @returns {OrgRole | null}
 */
export function getOrgRole(key) {
  return ownValue(ORG_ROLES, key);
}

/**
 * @param {string} key
 * @returns {PlatformRole | null}
 */
export function getPlatformRole(key) {
  return ownValue(PLATFORM_ROLES, key);
}
