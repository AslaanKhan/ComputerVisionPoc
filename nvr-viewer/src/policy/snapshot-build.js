// Turns the rows the snapshot loader read (snapshot.js) into a policy snapshot for can() (spec §8.4),
// plus the versions it was built from, which the cache (cache.js) checks on every request. Pure.

import { computeEntitlements } from '../features/entitlements.js';
import { buildTree } from './tree.js';
import { frozenMap, frozenSet } from './frozen.js';

/**
 * @typedef {{ orgs: Readonly<Record<string, string>>, platform: number, user: number|null }} SnapshotVersions
 *   orgs: org id -> versionKey of every org the snapshot depends on (the org, its parent, the subject orgs
 *   of its org grants).
 */
/**
 * @typedef {{
 *   orgs: Record<string, any>[], platformVersion: number|string, switchedOff: string[],
 *   planFeatures: Record<string, any>[], overrides: Record<string, any>[],
 *   sites: { id: string, timezone?: string }[], recorders: Record<string, any>[], cameras: Record<string, any>[],
 *   user: { id: string, security_version: number|string } | null,
 *   memberships: { org_id: string, role_id: string, status: string }[], groupIds: string[],
 *   grants: Record<string, any>[], rolePermissions: { role_id: string, permission: string }[],
 * }} SnapshotRows  memberships: all of the user's memberships (any org); orgs: the org, its parent and the
 *   subject orgs of the org grants.
 */

/**
 * What a cached snapshot must still match: the policy version, the status and the plan of one org. The
 * plan and status are part of it so a plan change or a suspension is seen even without a version bump.
 * @param {{ policy_version: number|string, status: string, plan_key: string }} org
 * @returns {string}
 */
export function versionKey(org) {
  return `${org.policy_version}:${org.status}:${org.plan_key}`;
}

const toNumber = (v) => (v === null || v === undefined ? null : Number(v));

function planFeaturesOf(rows, planKey) {
  return new Map(rows.filter((r) => r.plan_key === planKey)
    .map((r) => [r.feature_key, { enabled: r.enabled === true, limit: toNumber(r.limit_value) }]));
}

function overridesOf(rows, orgId) {
  return rows.filter((r) => r.org_id === orgId).map((r) => ({
    featureKey: r.feature_key, enabled: r.enabled === true, limitValue: toNumber(r.limit_value),
    expiresAt: r.expires_at ?? null,
  }));
}

function entitlementsOf(orgRow, rows, now, parent) {
  const org = { id: orgRow.id, kind: orgRow.kind, planKey: orgRow.plan_key, parentOrgId: orgRow.parent_org_id };
  return computeEntitlements({ org, now, parent, planFeatures: planFeaturesOf(rows.planFeatures, orgRow.plan_key),
    overrides: overridesOf(rows.overrides, orgRow.id), switchedOff: rows.switchedOff });
}

function permsByRole(rolePermissions) {
  const map = new Map();
  for (const { role_id: roleId, permission } of rolePermissions) {
    map.set(roleId, [...(map.get(roleId) ?? []), permission]);
  }
  return new Map([...map].map(([roleId, perms]) => [roleId, frozenSet(perms)]));
}

const NODE_ID = { site: 'site_id', recorder: 'recorder_id', camera: 'camera_id' };
const SUBJECT_ID = { user: 'subject_user_id', group: 'subject_group_id', org: 'subject_org_id' };

function grantOf(g, roles) {
  const nodeId = g.resource_type === 'org' ? g.org_id : g[NODE_ID[g.resource_type]];
  return Object.freeze({
    id: g.id, orgId: g.org_id, subjectType: g.subject_type, subjectId: g[SUBJECT_ID[g.subject_type]],
    node: Object.freeze({ type: g.resource_type, id: nodeId }), perms: roles.get(g.role_id) ?? frozenSet([]),
    validFrom: g.valid_from ?? null, validUntil: g.valid_until ?? null, schedule: g.schedule ?? null,
    ipAllow: g.ip_allow ?? null, playbackMaxDays: g.playback_max_days ?? null, revokedAt: g.revoked_at ?? null,
  });
}

function userPart(rows, orgId, userId) {
  const roles = permsByRole(rows.rolePermissions);
  const own = rows.memberships.find((m) => m.org_id === orgId);
  const membership = userId && own
    ? Object.freeze({ userId, status: own.status, roleId: own.role_id, perms: roles.get(own.role_id) ?? frozenSet([]) })
    : null;
  // Only an active membership of an active org passes an org grant on (a suspended or deleting org's
  // people keep nothing other orgs gave it).
  const orgStatus = new Map(rows.orgs.map((o) => [o.id, o.status]));
  const subjectOrgPerms = frozenMap(rows.memberships
    .filter((m) => m.org_id !== orgId && m.status === 'active' && orgStatus.get(m.org_id) === 'active')
    .map((m) => [m.org_id, roles.get(m.role_id) ?? frozenSet([])]));
  const grants = Object.freeze(rows.grants.map((g) => grantOf(g, roles)));
  // The snapshot depends on every subject org it read, used or not, so a status change there is seen.
  const subjectOrgIds = Object.freeze([...new Set(rows.memberships.filter((m) => m.org_id !== orgId)
    .map((m) => m.org_id))]);
  return { part: { membership, subjectOrgPerms, grants, groupIds: frozenSet(rows.groupIds) }, subjectOrgIds };
}

/**
 * @param {SnapshotRows} rows
 * @param {{ orgId: string, userId: string|null, now: number }} input  userId: the subject (for an
 *   impersonation, the target user)
 * @returns {{ snapshot: import('./can.js').PolicySnapshot, versions: SnapshotVersions }}
 */
export function buildSnapshot(rows, { orgId, userId, now }) {
  const orgRow = rows.orgs.find((o) => o.id === orgId);
  if (!orgRow) throw new Error('snapshot: org not found');
  const parentRow = orgRow.parent_org_id ? rows.orgs.find((o) => o.id === orgRow.parent_org_id) : null;
  if (orgRow.parent_org_id && !parentRow) throw new Error('snapshot: the parent org is missing');

  const parent = parentRow ? entitlementsOf(parentRow, rows, now, null) : null;
  const tree = buildTree({
    orgId, sites: rows.sites.map((s) => ({ id: s.id, timeZone: s.timezone ?? null })),
    recorders: rows.recorders.map((r) => ({ id: r.id, publicId: r.public_id, siteId: r.site_id })),
    cameras: rows.cameras.map((c) => ({ id: c.id, recorderId: c.recorder_id, cameraNo: Number(c.camera_no) })),
  });
  const { part: user, subjectOrgIds } = userId ? userPart(rows, orgId, userId)
    : { part: { membership: null, subjectOrgPerms: frozenMap([]), grants: Object.freeze([]), groupIds: frozenSet([]) },
      subjectOrgIds: [] };

  const snapshot = Object.freeze({
    org: Object.freeze({ id: orgRow.id, name: orgRow.name ?? null, kind: orgRow.kind, status: orgRow.status,
      planKey: orgRow.plan_key,
      parentOrgId: orgRow.parent_org_id ?? null, security: orgRow.security ?? {} }),
    entitlements: entitlementsOf(orgRow, rows, now, parent),
    tree,
    ...user,
  });
  const dependsOn = [orgId, parentRow?.id, ...subjectOrgIds].filter(Boolean);
  const orgs = Object.freeze(Object.fromEntries(rows.orgs.filter((o) => dependsOn.includes(o.id))
    .map((o) => [o.id, versionKey(o)])));
  const versions = Object.freeze({ orgs, platform: Number(rows.platformVersion),
    user: userId && rows.user ? Number(rows.user.security_version) : null });
  return { snapshot, versions };
}
