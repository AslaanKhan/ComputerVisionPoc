import test from 'node:test';
import assert from 'node:assert/strict';
import { can, checkFeature } from '../src/policy/can.js';
import { buildTree } from '../src/policy/tree.js';
import { DENY_STATUS } from '../src/policy/decision.js';
import { ORG_ROLES } from '../src/policy/roles.js';
import { ORG, REF, TREE_INPUT, NOW, DAY, PARTNER_ORG_ID, ctx, grant, snapshot, user } from './helpers/policy-fixture.js';

const outcome = (d) => (d.allow ? 'ALLOW' : d.code);

test('tree: paths from org down to camera, by uuid, public id or camera number', () => {
  const tree = buildTree(TREE_INPUT);
  const ids = (ref) => tree.pathOf(ref)?.map((n) => `${n.type}:${n.id}`) ?? null;
  assert.deepEqual(ids(REF.org), ['org:org-acme']);
  assert.deepEqual(ids(REF.north), ['org:org-acme', 'site:site-north']);
  assert.deepEqual(ids(REF.rec1), ['org:org-acme', 'site:site-north', 'recorder:rec-1']);
  assert.deepEqual(ids({ ...REF.rec1, recorderId: 'a1b2c3d4' }), ids(REF.rec1));
  assert.deepEqual(ids(REF.cam11), ['org:org-acme', 'site:site-north', 'recorder:rec-1', 'camera:cam-1-1']);
  assert.deepEqual(ids(REF.cam12), ['org:org-acme', 'site:site-north', 'recorder:rec-1', 'camera:cam-1-2']);
  assert.deepEqual(ids(REF.cam21), ['org:org-acme', 'site:site-south', 'recorder:rec-2', 'camera:cam-2-1']);
  assert.ok(Object.isFrozen(tree.pathOf(REF.cam11)));
});

test('tree: anything not in this org, unknown or inconsistent has no path', () => {
  const tree = buildTree(TREE_INPUT);
  const none = [
    REF.otherOrgRec, REF.missingRec,
    { type: 'org', orgId: 'org-other' },
    { type: 'org' },
    { type: 'site', orgId: ORG.id, siteId: 'site-west' },
    { type: 'camera', orgId: ORG.id, recorderId: 'rec-1', cameraNo: 9 },
    { type: 'camera', orgId: ORG.id, cameraId: 'cam-404' },
    { type: 'camera', orgId: ORG.id, cameraId: 'cam-1-2', recorderId: 'rec-2' },
    { type: 'recorder', orgId: ORG.id, recorderId: 'rec-1', siteId: 'site-south' },
    { type: 'camera', orgId: ORG.id, recorderId: 'rec-1', cameraNo: 1, siteId: 'site-south' },
    { type: 'camera', orgId: ORG.id, recorderId: 'rec-1' },
    { type: 'galaxy', orgId: ORG.id },
    null,
  ];
  for (const ref of none) assert.equal(tree.pathOf(ref), null, JSON.stringify(ref));
});

test('tree: refuses inconsistent input', () => {
  assert.throws(() => buildTree({ ...TREE_INPUT, recorders: [{ id: 'r', siteId: 'nope' }] }), /site/);
  assert.throws(() => buildTree({ ...TREE_INPUT, cameras: [{ id: 'c', recorderId: 'nope', cameraNo: 1 }] }), /recorder/);
  assert.throws(() => buildTree({ orgId: '' }), /orgId/);
});

test('can: membership roles, deny by default, NOT_FOUND vs PERMISSION_DENIED (table)', () => {
  const owner = snapshot({ userId: 'u-own', role: 'owner' });
  const viewer = snapshot({ userId: 'u-view', role: 'viewer' });
  const nobody = snapshot({ userId: 'u-none' });
  const suspendedMember = snapshot({ userId: 'u-view', role: 'viewer', membershipStatus: 'suspended' });
  const cases = [
    ['owner watches live', 'u-own', owner, 'live.view', REF.cam21, 'ALLOW'],
    ['owner manages recorders on a site', 'u-own', owner, 'recorders.manage', REF.north, 'ALLOW'],
    ['viewer watches live anywhere in the org', 'u-view', viewer, 'live.hd', REF.cam12, 'ALLOW'],
    ['viewer cannot change settings', 'u-view', viewer, 'settings.write', REF.rec1, 'PERMISSION_DENIED'],
    ['no membership, no grants: existence hidden', 'u-none', nobody, 'live.view', REF.cam11, 'NOT_FOUND'],
    ['a suspended membership gives nothing', 'u-view', suspendedMember, 'live.view', REF.cam11, 'NOT_FOUND'],
    ['a resource in another org is not found', 'u-own', owner, 'live.view', REF.otherOrgRec, 'NOT_FOUND'],
    ['an unknown recorder is not found', 'u-own', owner, 'recorders.read', REF.missingRec, 'NOT_FOUND'],
    ['membership of someone else is ignored', 'u-other', owner, 'live.view', REF.cam11, 'NOT_FOUND'],
  ];
  for (const [name, uid, snap, perm, ref, want] of cases) {
    const d = can(user(uid), perm, ref, ctx(), snap);
    assert.equal(outcome(d), want, name);
    if (!d.allow) assert.equal(d.status, DENY_STATUS[d.code], name);
  }
  assert.equal(can(user('u-none'), 'live.view', REF.cam11, ctx(), nobody).status, 404);
  assert.equal(can(user('u-view'), 'settings.write', REF.rec1, ctx(), viewer).status, 403);
});

test('can: grants inherit down org -> site -> recorder -> camera, never up or sideways', () => {
  const siteGrant = grant('user', 'u-g', { type: 'site', id: 'site-north' }, 'viewer');
  const camGrant = grant('user', 'u-g', { type: 'camera', id: 'cam-2-1' }, 'live_only');
  const snap = snapshot({ userId: 'u-g', grants: [siteGrant, camGrant] });
  const cases = [
    ['site grant reaches its recorder', 'recorders.read', REF.rec1, 'ALLOW'],
    ['site grant reaches its cameras', 'playback.view', REF.cam12, 'ALLOW'],
    ['site grant does not reach the org node', 'views.read', REF.org, 'NOT_FOUND'],
    ['camera grant gives live on that camera', 'live.view', REF.cam21, 'ALLOW'],
    ['camera grant is not playback', 'playback.view', REF.cam21, 'PERMISSION_DENIED'],
    ['camera grant does not reach its recorder', 'recorders.read', REF.rec2, 'NOT_FOUND'],
    ['nothing on the other site', 'recorders.read', REF.south, 'NOT_FOUND'],
  ];
  for (const [name, perm, ref, want] of cases) assert.equal(outcome(can(user('u-g'), perm, ref, ctx(), snap)), want, name);
});

test('can: grant subjects must match: user, group, org (intersected with the user\'s role there)', () => {
  const grants = [
    grant('user', 'u-x', { type: 'recorder', id: 'rec-1' }, 'viewer'),
    grant('group', 'grp-night', { type: 'site', id: 'site-south' }, 'guard'),
    grant('org', PARTNER_ORG_ID, { type: 'recorder', id: 'rec-1' }, 'live_recordings'),
    grant('user', 'u-x', { type: 'recorder', id: 'rec-2' }, 'owner', { revokedAt: NOW - DAY }),
    grant('user', 'u-x', { type: 'org', id: ORG.id }, 'owner', { orgId: 'org-elsewhere' }),
  ];
  const partnerOperator = [[PARTNER_ORG_ID, ORG_ROLES.operator.perms]];
  const partnerLiveOnly = [[PARTNER_ORG_ID, ORG_ROLES.live_only.perms]];
  const cases = [
    ['user grant for someone else', { userId: 'u-y', grants }, 'u-y', 'recorders.read', REF.rec1, 'NOT_FOUND'],
    ['user grant for this user', { userId: 'u-x', grants }, 'u-x', 'recorders.read', REF.rec1, 'ALLOW'],
    ['group member gets the group grant', { userId: 'u-y', role: 'viewer', groupIds: ['grp-night'], grants }, 'u-y', 'ptz.control',
      REF.cam21, 'ALLOW'],
    ['not in the group: nothing', { userId: 'u-z', grants }, 'u-z', 'ptz.control', REF.cam21, 'NOT_FOUND'],
    ['org grant: grant ∩ the user\'s partner role', { userId: 'u-p', grants, subjectOrgPerms: partnerOperator }, 'u-p',
      'playback.view', REF.cam11, 'ALLOW'],
    ['org grant: the partner role lacks playback', { userId: 'u-p', grants, subjectOrgPerms: partnerLiveOnly }, 'u-p',
      'playback.view', REF.cam11, 'PERMISSION_DENIED'],
    ['org grant: not a member of the partner org', { userId: 'u-p', grants }, 'u-p', 'live.view', REF.cam11,
      'NOT_FOUND'],
    ['a revoked grant gives nothing', { userId: 'u-x', grants }, 'u-x', 'recorders.read', REF.rec2, 'NOT_FOUND'],
    ['a grant of another org is ignored', { userId: 'u-x', grants }, 'u-x', 'settings.write', REF.rec1,
      'PERMISSION_DENIED'],
  ];
  for (const [name, snapInput, uid, perm, ref, want] of cases) {
    assert.equal(outcome(can(user(uid), perm, ref, ctx(), snapshot(snapInput))), want, name);
  }
});

test('can: the feature layer is judged on the org that owns the resource', () => {
  const free = snapshot({ userId: 'u-own', role: 'owner', org: { planKey: 'free' } });
  const killed = snapshot({ userId: 'u-own', role: 'owner', entitlementInput: { switchedOff: ['live.ptz'] } });
  const cases = [
    ['plan lacks HD', free, 'live.hd', REF.cam11, 'NOT_IN_PLAN', 'live.hd'],
    ['plan has live', free, 'live.view', REF.cam11, 'ALLOW', undefined],
    ['kill switch', killed, 'ptz.control', REF.cam11, 'FEATURE_DISABLED_PLATFORM', 'live.ptz'],
    ['platform-only lab for a customer', killed, 'lab.use', REF.org, 'NOT_IN_PLAN', 'ai.lab'],
    ['no feature behind the permission', free, 'members.read', REF.org, 'ALLOW', undefined],
  ];
  for (const [name, snap, perm, ref, want, feature] of cases) {
    const d = can(user('u-own'), perm, ref, ctx(), snap);
    assert.equal(outcome(d), want, name);
    assert.equal(d.feature, feature, name);
  }
});

test('can: the feature layer does not reveal anything to someone with no rights here', () => {
  const snap = snapshot({ userId: 'u-none', org: { planKey: 'free' } });
  assert.equal(can(user('u-none'), 'live.hd', REF.cam11, ctx(), snap).code, 'NOT_FOUND');
});

test('can: a child org above its parent ceiling is refused with PARENT_CEILING', () => {
  const integrator = { id: 'org-int', kind: 'integrator', planKey: 'integrator' };
  const parent = snapshot({ org: integrator }).entitlements;
  const snap = snapshot({ userId: 'u-own', role: 'owner', org: { planKey: 'enterprise', parentOrgId: 'org-int' },
    entitlementInput: { parent } });
  const d = can(user('u-own'), 'support.approve', REF.org, ctx(), snap);
  assert.deepEqual({ code: d.code, status: d.status, feature: d.feature },
    { code: 'PARENT_CEILING', status: 403, feature: 'support.approvalRequired' });
});

test('can: a suspended org refuses its members', () => {
  const snap = snapshot({ userId: 'u-own', role: 'owner', org: { status: 'suspended' } });
  assert.equal(can(user('u-own'), 'live.view', REF.cam11, ctx(), snap).code, 'ORG_SUSPENDED');
});

test('can: the legacy principal is allowed everything its features allow', () => {
  const snap = { org: ORG, entitlements: snapshot({ org: { kind: 'platform', planKey: 'internal' } }).entitlements };
  const legacy = { kind: 'legacy' };
  assert.deepEqual({ ...can(legacy, 'settings.write', REF.rec1, ctx(), snap).obligations },
    { playbackFrom: null, until: null, readOnly: false });
  assert.equal(outcome(can(legacy, 'platform.diagnostics', null, ctx(), snap)), 'ALLOW');
  assert.equal(outcome(can(legacy, 'lab.use', REF.org, ctx(), snap)), 'ALLOW');
  const noLab = { ...snap, entitlements: snapshot({ org: { kind: 'platform', planKey: 'internal' },
    entitlementInput: { switchedOff: ['ai.lab'] } }).entitlements };
  assert.equal(can(legacy, 'lab.use', REF.org, ctx(), noLab).code, 'FEATURE_DISABLED_PLATFORM');
  assert.equal(can(legacy, 'live.view', REF.cam11, ctx(), { org: ORG, entitlements: new Map() }).code, 'NOT_IN_PLAN');
});

test('can: decisions are frozen; allow carries obligations', () => {
  const snap = snapshot({ userId: 'u-own', role: 'owner' });
  const d = can(user('u-own'), 'playback.view', REF.cam11, ctx(), snap);
  assert.ok(Object.isFrozen(d) && Object.isFrozen(d.obligations));
  assert.equal(d.obligations.playbackFrom, NOW - 90 * DAY);
  assert.equal(d.obligations.until, null);
  assert.equal(d.obligations.readOnly, false);
  const denied = can(user('u-x'), 'live.view', REF.cam11, ctx(), snap);
  assert.ok(Object.isFrozen(denied));
});

test('can: programming errors throw', () => {
  const snap = snapshot({ userId: 'u-own', role: 'owner' });
  assert.throws(() => can(user('u-own'), 'live.nope', REF.cam11, ctx(), snap), /unknown permission/);
  assert.throws(() => can(null, 'live.view', REF.cam11, ctx(), snap), /principal/);
  assert.throws(() => can(user('u-own'), 'live.view', REF.cam11, {}, snap), /now/);
  assert.throws(() => can(user('u-own'), 'live.view', REF.cam11, ctx(), null), /snapshot/);
});

test('checkFeature: a route-level feature gate', () => {
  const snap = snapshot({ org: { planKey: 'free' } });
  assert.equal(checkFeature(snap, 'live.view'), null);
  assert.deepEqual({ ...checkFeature(snap, 'tools.rpcConsole') },
    { allow: false, code: 'NOT_IN_PLAN', status: 403, feature: 'tools.rpcConsole' });
});

test('can: the platform org may manage customer orgs, never approve support (decision 2026-12-22)', () => {
  const snap = snapshot({ userId: 'u-own', role: 'owner', org: { kind: 'platform', planKey: 'internal' } });
  assert.equal(outcome(can(user('u-own'), 'customers.manage', REF.org, ctx(), snap)), 'ALLOW');
  const d = can(user('u-own'), 'support.approve', REF.org, ctx(), snap);
  assert.deepEqual({ code: d.code, feature: d.feature }, { code: 'NOT_IN_PLAN', feature: 'support.approvalRequired' });
});
