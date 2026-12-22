// T3.1: building a policy snapshot (spec §8.4) from the rows the loader reads. The assembly is pure, so
// it is tested here with plain rows; the SQL half is exercised on PGlite once the tables exist.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSnapshot, versionKey } from '../src/policy/snapshot-build.js';
import { can } from '../src/policy/can.js';
import { ORG_ROLES } from '../src/policy/roles.js';

const NOW = Date.UTC(2026, 11, 22, 6, 30);
const ORG = 'o-acme';
const PARENT = 'o-int';
const PARTNER = 'o-partner';
const USER = 'u-1';

const planRows = (planKey, values) => Object.entries(values)
  .map(([feature_key, [enabled, limit_value]]) => ({ plan_key: planKey, feature_key, enabled, limit_value }));

function rows(extra = {}) {
  return {
    orgs: [{ id: ORG, kind: 'business', status: 'active', plan_key: 'biz', parent_org_id: null,
      security: { ipAllowlist: null }, policy_version: '7' }],
    platformVersion: '3',
    switchedOff: [],
    planFeatures: planRows('biz', { 'live.view': [true, null], 'live.hd': [true, null], 'recordings.playback': [true, null],
      'limit.playbackDays': [true, '30'], 'settings.read': [true, null], 'sharing.grants': [true, null],
      'sharing.crossOrg': [true, null] }),
    overrides: [],
    sites: [{ id: 's-1' }],
    recorders: [{ id: 'r-1', public_id: 'a1b2c3d4', site_id: 's-1' }],
    cameras: [{ id: 'c-1', recorder_id: 'r-1', camera_no: 1 }, { id: 'c-2', recorder_id: 'r-1', camera_no: 2 }],
    user: { id: USER, security_version: '4' },
    memberships: [{ org_id: ORG, role_id: 'role-viewer', status: 'active' }],
    groupIds: [],
    grants: [],
    rolePermissions: [...ORG_ROLES.viewer.perms].map((permission) => ({ role_id: 'role-viewer', permission })),
    ...extra,
  };
}

const ctx = { now: NOW, ip: '203.0.113.7', requestId: 'r' };
const principal = { kind: 'user', userId: USER, authAt: NOW };
const ref = (cameraNo) => ({ type: 'camera', orgId: ORG, recorderId: 'a1b2c3d4', cameraNo });

test('snapshot: org, entitlements from the database plan, tree and membership', () => {
  const { snapshot, versions } = buildSnapshot(rows(), { orgId: ORG, userId: USER, now: NOW });
  assert.deepEqual(snapshot.org, { id: ORG, name: null, kind: 'business', status: 'active', planKey: 'biz', parentOrgId: null,
    security: { ipAllowlist: null } });
  assert.equal(snapshot.entitlements.get('live.hd').enabled, true);
  assert.equal(snapshot.entitlements.get('live.ptz').enabled, false, 'a key missing from the plan rows is off');
  assert.equal(snapshot.entitlements.get('limit.playbackDays').limit, 30, 'bigint text is read as a number');
  assert.equal(can(principal, 'live.view', ref(2), ctx, snapshot).allow, true);
  assert.equal(can(principal, 'settings.read', { type: 'recorder', orgId: ORG, recorderId: 'r-1' }, ctx, snapshot).code,
    'PERMISSION_DENIED');
  assert.deepEqual(versions, { orgs: { [ORG]: '7:active:biz' }, platform: 3, user: 4 });
  assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.membership.perms) === true);
});

test('snapshot: overrides (expired ones lapse) and kill switches', () => {
  const r = rows({
    overrides: [
      { org_id: ORG, feature_key: 'live.ptz', enabled: true, limit_value: null, expires_at: new Date(NOW + 1000) },
      { org_id: ORG, feature_key: 'settings.read', enabled: false, limit_value: null, expires_at: new Date(NOW - 1) },
    ],
    switchedOff: ['live.hd'],
  });
  const { snapshot } = buildSnapshot(r, { orgId: ORG, userId: USER, now: NOW });
  assert.equal(snapshot.entitlements.get('live.ptz').source, 'override');
  assert.equal(snapshot.entitlements.get('settings.read').enabled, true, 'expired override lapsed');
  assert.equal(snapshot.entitlements.get('live.hd').source, 'killswitch');
});

test('snapshot: a child org gets its parent\'s ceiling, and depends on the parent\'s version', () => {
  const r = rows({
    orgs: [
      { id: ORG, kind: 'business', status: 'active', plan_key: 'biz', parent_org_id: PARENT, security: {}, policy_version: 2 },
      { id: PARENT, kind: 'integrator', status: 'active', plan_key: 'int', parent_org_id: null, security: {}, policy_version: 9 },
    ],
    planFeatures: [...rows().planFeatures, ...planRows('int', { 'live.view': [true, null] })],
  });
  const { snapshot, versions } = buildSnapshot(r, { orgId: ORG, userId: USER, now: NOW });
  assert.equal(snapshot.entitlements.get('live.view').enabled, true);
  assert.equal(snapshot.entitlements.get('live.hd').source, 'parent');
  assert.deepEqual(versions.orgs, { [ORG]: '2:active:biz', [PARENT]: '9:active:int' });
  assert.throws(() => buildSnapshot(rows({ orgs: [r.orgs[0]] }), { orgId: ORG, userId: USER, now: NOW }), /parent/);
});

test('snapshot: grants of every subject kind, with nodes, constraints and roles expanded', () => {
  const r = rows({
    memberships: [
      { org_id: ORG, role_id: 'role-viewer', status: 'suspended' },
      { org_id: PARTNER, role_id: 'role-operator', status: 'active' },
    ],
    groupIds: ['g-1'],
    orgs: [...rows().orgs, { id: PARTNER, kind: 'business', status: 'active', plan_key: 'biz', parent_org_id: null,
      security: {}, policy_version: 5 }],
    grants: [
      { id: 'gr-1', org_id: ORG, subject_type: 'user', subject_user_id: USER, subject_group_id: null, subject_org_id: null,
        resource_type: 'camera', site_id: null, recorder_id: null, camera_id: 'c-1', role_id: 'role-live',
        valid_from: null, valid_until: new Date(NOW + 3600e3), schedule: null, ip_allow: ['203.0.113.0/24'],
        playback_max_days: 2, revoked_at: null },
      { id: 'gr-2', org_id: ORG, subject_type: 'org', subject_user_id: null, subject_group_id: null,
        subject_org_id: PARTNER, resource_type: 'site', site_id: 's-1', recorder_id: null, camera_id: null,
        role_id: 'role-viewer', valid_from: null, valid_until: null, schedule: null, ip_allow: null,
        playback_max_days: null, revoked_at: null },
      { id: 'gr-3', org_id: ORG, subject_type: 'group', subject_user_id: null, subject_group_id: 'g-1',
        subject_org_id: null, resource_type: 'org', site_id: null, recorder_id: null, camera_id: null,
        role_id: 'role-live', valid_from: null, valid_until: null, schedule: { tz: 'UTC', windows: [] }, ip_allow: null,
        playback_max_days: null, revoked_at: null },
    ],
    rolePermissions: [
      ...[...ORG_ROLES.viewer.perms].map((permission) => ({ role_id: 'role-viewer', permission })),
      ...[...ORG_ROLES.operator.perms].map((permission) => ({ role_id: 'role-operator', permission })),
      { role_id: 'role-live', permission: 'live.view' },
    ],
  });
  const { snapshot, versions } = buildSnapshot(r, { orgId: ORG, userId: USER, now: NOW });
  assert.equal(snapshot.membership.status, 'suspended');
  assert.deepEqual([...snapshot.groupIds], ['g-1']);
  const [g1, g2, g3] = snapshot.grants;
  assert.deepEqual({ ...g1, perms: [...g1.perms] }, { id: 'gr-1', orgId: ORG, subjectType: 'user', subjectId: USER,
    node: { type: 'camera', id: 'c-1' }, perms: ['live.view'], validFrom: null, validUntil: new Date(NOW + 3600e3),
    schedule: null, ipAllow: ['203.0.113.0/24'], playbackMaxDays: 2, revokedAt: null });
  assert.deepEqual([g2.subjectType, g2.subjectId, g2.node], ['org', PARTNER, { type: 'site', id: 's-1' }]);
  assert.deepEqual(g3.node, { type: 'org', id: ORG });
  assert.ok(snapshot.subjectOrgPerms.get(PARTNER).has('playback.view'));
  assert.equal(snapshot.subjectOrgPerms.has(ORG), false, 'only other orgs, and only active memberships');
  assert.deepEqual(versions.orgs, { [ORG]: '7:active:biz', [PARTNER]: '5:active:biz' });
  // The partner org grant (viewer ∩ operator) gives playback on the site; the user grant caps nothing then.
  const d = can(principal, 'playback.view', ref(1), ctx, snapshot);
  assert.equal(d.allow, true);
  assert.equal(d.obligations.playbackFrom, NOW - 30 * 86400e3, 'the plan caps; the uncapped org grant wins');
});

test('snapshot: no user (API key, guest link): no membership or grants', () => {
  const { snapshot, versions } = buildSnapshot(rows({ user: null, memberships: [], rolePermissions: [] }),
    { orgId: ORG, userId: null, now: NOW });
  assert.equal(snapshot.membership, null);
  assert.deepEqual(snapshot.grants, []);
  assert.equal(versions.user, null);
});

test('snapshot: the org must be there', () => {
  assert.throws(() => buildSnapshot(rows({ orgs: [] }), { orgId: ORG, userId: USER, now: NOW }), /org not found/);
});

test('versionKey: one string per org from version, status and plan', () => {
  assert.equal(versionKey({ policy_version: 3, status: 'suspended', plan_key: 'pro' }), '3:suspended:pro');
});
