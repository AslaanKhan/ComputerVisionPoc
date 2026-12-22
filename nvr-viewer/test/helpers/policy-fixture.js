// A hand-built policy snapshot for the can() tests: one business org with two sites, two recorders and
// three cameras, plus helpers to give a principal a membership, groups and grants.
import { buildTree } from '../../src/policy/tree.js';
import { computeEntitlements } from '../../src/features/entitlements.js';
import { ORG_ROLES, PLATFORM_ROLES } from '../../src/policy/roles.js';

export const NOW = Date.UTC(2026, 11, 22, 6, 30, 0); // Tue 2026-12-22 12:00 in Asia/Kolkata
export const MIN = 60e3;
export const DAY = 86400e3;

export const ORG = Object.freeze({ id: 'org-acme', kind: 'business', planKey: 'business', status: 'active' });
export const PARTNER_ORG_ID = 'org-partner';

export const TREE_INPUT = Object.freeze({
  orgId: ORG.id,
  sites: [{ id: 'site-north' }, { id: 'site-south' }],
  recorders: [
    { id: 'rec-1', publicId: 'a1b2c3d4', siteId: 'site-north' },
    { id: 'rec-2', publicId: 'b2c3d4e5', siteId: 'site-south' },
  ],
  cameras: [
    { id: 'cam-1-1', recorderId: 'rec-1', cameraNo: 1 },
    { id: 'cam-1-2', recorderId: 'rec-1', cameraNo: 2 },
    { id: 'cam-2-1', recorderId: 'rec-2', cameraNo: 1 },
  ],
});

export const REF = Object.freeze({
  org: { type: 'org', orgId: ORG.id },
  north: { type: 'site', orgId: ORG.id, siteId: 'site-north' },
  south: { type: 'site', orgId: ORG.id, siteId: 'site-south' },
  rec1: { type: 'recorder', orgId: ORG.id, recorderId: 'rec-1' },
  rec2: { type: 'recorder', orgId: ORG.id, recorderId: 'rec-2' },
  cam11: { type: 'camera', orgId: ORG.id, recorderId: 'rec-1', cameraNo: 1 },
  cam12: { type: 'camera', orgId: ORG.id, cameraId: 'cam-1-2' },
  cam21: { type: 'camera', orgId: ORG.id, recorderId: 'b2c3d4e5', cameraNo: 1 },
  otherOrgRec: { type: 'recorder', orgId: 'org-other', recorderId: 'rec-9' },
  missingRec: { type: 'recorder', orgId: ORG.id, recorderId: 'rec-404' },
});

export const user = (userId, extra = {}) => ({ kind: 'user', userId, sessionId: `s-${userId}`, authAt: NOW - 2 * MIN,
  amr: ['pwd'], ...extra });

let grantSeq = 0;
/** A grant row as the snapshot loader will hand it over. */
export function grant(subjectType, subjectId, node, roleKey, extra = {}) {
  grantSeq += 1;
  return { id: `g-${grantSeq}`, orgId: ORG.id, subjectType, subjectId, node, perms: ORG_ROLES[roleKey].perms,
    revokedAt: null, ...extra };
}

export function snapshot({
  userId = null, role = null, membershipStatus = 'active', groupIds = [], grants = [], subjectOrgPerms = [],
  org = {}, entitlementInput = {},
} = {}) {
  const fullOrg = { ...ORG, ...org };
  return {
    org: fullOrg,
    entitlements: computeEntitlements({ org: fullOrg, now: NOW, ...entitlementInput }),
    tree: buildTree(TREE_INPUT),
    membership: role ? { userId, status: membershipStatus, roleKey: role, perms: ORG_ROLES[role].perms } : null,
    groupIds: new Set(groupIds),
    grants,
    subjectOrgPerms: new Map(subjectOrgPerms),
  };
}

export const ctx = (extra = {}) => ({ now: NOW, ip: '203.0.113.7', requestId: 'req-1', ...extra });

/** A platform staff record holding exactly its built-in role's permissions. */
export function staff(roleKey, { orgScope = 'all', orgs = [] } = {}) {
  return { roleKey, platformPerms: PLATFORM_ROLES[roleKey].platformPerms, orgScope, orgs: new Map(orgs) };
}

/** A live support session for the fixture org. */
export function support(mode, extra = {}) {
  return { id: 'ss-1', orgId: ORG.id, mode, staffUserId: 'u-staff', writeAllowed: false, expiresAt: NOW + 30 * MIN,
    breakGlass: false, ...(mode === 'impersonate' ? { targetUserId: 'u-view' } : {}), ...extra };
}

/** A staff member signed in with TOTP (staff always use a second factor; platformCan refuses a password alone). */
export const staffUser = (roleKey, extra = {}) => user('u-staff', { staff: staff(roleKey), amr: ['pwd', 'otp'], ...extra });
