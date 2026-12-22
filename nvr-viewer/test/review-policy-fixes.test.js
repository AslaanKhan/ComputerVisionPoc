// Review fixes (2026-12-22) to where rights come from: a suspended member keeps nothing through groups or
// their own grants, and the people of a suspended org keep nothing other orgs gave that org.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSnapshot } from '../src/policy/snapshot-build.js';
import { can } from '../src/policy/can.js';
import { ORG_ROLES } from '../src/policy/roles.js';

const NOW = Date.UTC(2026, 11, 22, 6, 30);
const ORG = 'o-acme';
const PARTNER = 'o-partner';
const USER = 'u-1';

const planRows = (planKey, values) => Object.entries(values)
  .map(([feature_key, [enabled, limit_value]]) => ({ plan_key: planKey, feature_key, enabled, limit_value }));

const orgRow = (id, status = 'active') => ({ id, kind: 'business', status, plan_key: 'biz', parent_org_id: null,
  security: {}, policy_version: '1' });

const grantRow = (id, subject, extra = {}) => ({
  id, org_id: ORG, subject_type: subject.type, subject_user_id: subject.type === 'user' ? subject.id : null,
  subject_group_id: subject.type === 'group' ? subject.id : null, subject_org_id: subject.type === 'org' ? subject.id : null,
  resource_type: 'camera', site_id: null, recorder_id: null, camera_id: 'c-1', role_id: 'role-live',
  valid_from: null, valid_until: null, schedule: null, ip_allow: null, playback_max_days: null, revoked_at: null, ...extra,
});

function rows(extra = {}) {
  return {
    orgs: [orgRow(ORG)],
    platformVersion: '1',
    switchedOff: [],
    planFeatures: planRows('biz', { 'live.view': [true, null], 'sharing.grants': [true, null],
      'sharing.crossOrg': [true, null] }),
    overrides: [],
    sites: [{ id: 's-1' }],
    recorders: [{ id: 'r-1', public_id: 'a1b2c3d4', site_id: 's-1' }],
    cameras: [{ id: 'c-1', recorder_id: 'r-1', camera_no: 1 }],
    user: { id: USER, security_version: '1' },
    memberships: [{ org_id: ORG, role_id: 'role-none', status: 'active' }],
    groupIds: [],
    grants: [],
    rolePermissions: [
      { role_id: 'role-live', permission: 'live.view' },
      ...[...ORG_ROLES.viewer.perms].map((permission) => ({ role_id: 'role-viewer', permission })),
    ],
    ...extra,
  };
}

const ctx = { now: NOW, ip: '203.0.113.7', requestId: 'r' };
const principal = { kind: 'user', userId: USER, authAt: NOW };
const camera = { type: 'camera', orgId: ORG, recorderId: 'a1b2c3d4', cameraNo: 1 };
const liveView = (r) => can(principal, 'live.view', camera, ctx,
  buildSnapshot(r, { orgId: ORG, userId: USER, now: NOW }).snapshot).allow;

test('a group grant works for an active member only', () => {
  const grants = [grantRow('g-group', { type: 'group', id: 'grp-1' })];
  assert.equal(liveView(rows({ groupIds: ['grp-1'], grants })), true);
  const suspended = [{ org_id: ORG, role_id: 'role-none', status: 'suspended' }];
  assert.equal(liveView(rows({ groupIds: ['grp-1'], grants, memberships: suspended })), false,
    'a suspended member keeps nothing through their groups');
});

test('a user grant to a suspended member is dead, not a cross-org grant', () => {
  const grants = [grantRow('g-user', { type: 'user', id: USER })];
  assert.equal(liveView(rows({ grants })), true);
  const suspended = [{ org_id: ORG, role_id: 'role-none', status: 'suspended' }];
  assert.equal(liveView(rows({ grants, memberships: suspended })), false);
  assert.equal(liveView(rows({ grants, memberships: [] })), true, 'someone who is not a member: a cross-org grant');
});

test('an org grant passes on only while the receiving org is active', () => {
  const grants = [grantRow('g-org', { type: 'org', id: PARTNER })];
  const memberships = [{ org_id: PARTNER, role_id: 'role-viewer', status: 'active' }];
  assert.equal(liveView(rows({ grants, memberships, orgs: [orgRow(ORG), orgRow(PARTNER)] })), true);
  for (const status of ['suspended', 'deleting']) {
    const r = rows({ grants, memberships, orgs: [orgRow(ORG), orgRow(PARTNER, status)] });
    assert.equal(liveView(r), false, `a ${status} org passes nothing on`);
    const { versions } = buildSnapshot(r, { orgId: ORG, userId: USER, now: NOW });
    assert.ok(versions.orgs[PARTNER], 'the snapshot still depends on that org, so its return is seen');
  }
});
