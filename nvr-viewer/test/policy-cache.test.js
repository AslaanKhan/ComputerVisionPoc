// T3.2: the snapshot cache and its per-request version check (spec §8.4). The database is faked here by
// an in-memory state whose writes bump versions the way the triggers do (§3.2: memberships, grants,
// role_permissions and overrides bump their org's policy_version; plans and kill switches bump
// platform_state). Every bump must make the very next request see the change.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSnapshotCache, sameVersions } from '../src/policy/cache.js';
import { buildSnapshot, versionKey } from '../src/policy/snapshot-build.js';
import { can } from '../src/policy/can.js';
import { ORG_ROLES } from '../src/policy/roles.js';

const T0 = Date.UTC(2026, 11, 22, 6, 30);
const ORG = 'o-1';
const USER = 'u-1';
const allOn = (keys) => keys.map((feature_key) => ({ plan_key: 'biz', feature_key, enabled: true, limit_value: null }));

function fakeDb() {
  const state = {
    org: { id: ORG, kind: 'business', status: 'active', plan_key: 'biz', parent_org_id: null, security: {}, policy_version: 1 },
    platformVersion: 1,
    switchedOff: [],
    planFeatures: [...allOn(['live.view', 'live.ptz', 'recordings.playback', 'settings.read', 'sharing.grants',
      'sharing.crossOrg']),
      { plan_key: 'small', feature_key: 'live.view', enabled: true, limit_value: null }],
    overrides: [],
    memberships: [{ org_id: ORG, role_id: 'r-op', status: 'active' }],
    grants: [],
    rolePermissions: [...ORG_ROLES.operator.perms].map((permission) => ({ role_id: 'r-op', permission })),
    userVersion: 1,
  };
  const calls = { load: 0, versions: 0 };
  const bumpOrg = () => { state.org = { ...state.org, policy_version: state.org.policy_version + 1 }; };
  const db = {
    state, calls,
    async load({ orgId, userId, now }) {
      calls.load += 1;
      const rows = {
        orgs: [state.org], platformVersion: state.platformVersion, switchedOff: state.switchedOff,
        planFeatures: state.planFeatures, overrides: state.overrides,
        sites: [{ id: 's-1' }], recorders: [{ id: 'rec-1', public_id: 'a1b2c3d4', site_id: 's-1' }],
        cameras: [{ id: 'cam-1', recorder_id: 'rec-1', camera_no: 1 }],
        user: { id: USER, security_version: state.userVersion }, memberships: state.memberships, groupIds: [],
        grants: state.grants, rolePermissions: state.rolePermissions,
      };
      return buildSnapshot(rows, { orgId, userId, now });
    },
    async fetchVersions(orgIds) {
      calls.versions += 1;
      return { orgs: Object.fromEntries(orgIds.filter((id) => id === ORG).map((id) => [id, versionKey(state.org)])),
        platform: state.platformVersion, user: state.userVersion };
    },
    // Writes, with the bumps the triggers make.
    setMemberships(m) { state.memberships = m; bumpOrg(); },
    setGrants(g) { state.grants = g; bumpOrg(); },
    setRolePermissions(rp) { state.rolePermissions = rp; bumpOrg(); },
    setOverrides(o) { state.overrides = o; bumpOrg(); },
    setPlan(planKey) { state.org = { ...state.org, plan_key: planKey }; },        // no bump: the key sees it
    killSwitch(key) { state.switchedOff = [...state.switchedOff, key]; state.platformVersion += 1; },
  };
  return db;
}

const CAM = { type: 'camera', orgId: ORG, recorderId: 'rec-1', cameraNo: 1 };
const principal = { kind: 'user', userId: USER, authAt: T0 };

function setup() {
  const db = fakeDb();
  let now = T0;
  const cache = createSnapshotCache({ load: (i) => db.load(i), fetchVersions: (ids, uid) => db.fetchVersions(ids, uid),
    clock: () => now });
  const ask = async (perm, res = CAM) => {
    const snap = await cache.get({ principalKey: `user:${USER}`, orgId: ORG, userId: USER });
    const d = can(principal, perm, res, { now, ip: '203.0.113.7', requestId: 'r' }, snap);
    return d.allow ? 'ALLOW' : d.code;
  };
  return { db, cache, ask, advance: (ms) => { now += ms; } };
}

test('cache: a hit costs exactly one versions query and no load', async () => {
  const { db, ask } = setup();
  assert.equal(await ask('live.view'), 'ALLOW');
  assert.deepEqual({ ...db.calls }, { load: 1, versions: 0 });
  assert.equal(await ask('live.view'), 'ALLOW');
  assert.equal(await ask('ptz.control'), 'ALLOW');
  assert.deepEqual({ ...db.calls }, { load: 1, versions: 2 });
});

test('cache: every bump is seen on the next request (table)', async () => {
  const grantRow = { id: 'g-1', org_id: ORG, subject_type: 'user', subject_user_id: USER, resource_type: 'camera',
    camera_id: 'cam-1', role_id: 'r-op', revoked_at: null };
  const cases = [
    ['membership removed', (db) => db.setMemberships([]), 'live.view', 'NOT_FOUND'],
    ['membership suspended', (db) => db.setMemberships([{ org_id: ORG, role_id: 'r-op', status: 'suspended' }]),
      'live.view', 'NOT_FOUND'],
    ['role edited', (db) => db.setRolePermissions(db.state.rolePermissions.filter((r) => r.permission !== 'ptz.control')),
      'ptz.control', 'PERMISSION_DENIED'],
    ['override turns a feature off', (db) => db.setOverrides([{ org_id: ORG, feature_key: 'live.ptz', enabled: false,
      limit_value: null, expires_at: null }]), 'ptz.control', 'NOT_IN_PLAN'],
    ['plan changed', (db) => db.setPlan('small'), 'ptz.control', 'NOT_IN_PLAN'],
    ['kill switch', (db) => db.killSwitch('live.ptz'), 'ptz.control', 'FEATURE_DISABLED_PLATFORM'],
  ];
  for (const [name, change, perm, want] of cases) {
    const { db, ask } = setup();
    assert.equal(await ask(perm), 'ALLOW', `${name}: before`);
    change(db);
    assert.equal(await ask(perm), want, `${name}: the next request`);
    assert.equal(db.calls.load, 2, `${name}: rebuilt once`);
  }
  // A revoked grant: the user's only right was the grant.
  const { db, ask } = setup();
  db.setMemberships([]);
  db.setGrants([grantRow]);
  assert.equal(await ask('live.view'), 'ALLOW');
  db.setGrants([{ ...grantRow, revoked_at: new Date(T0) }]);
  assert.equal(await ask('live.view'), 'NOT_FOUND', 'revoked grant: denied on the next request');
});

test('cache: the user\'s security version (sign-out everywhere, password change) forces a rebuild', async () => {
  const { db, ask } = setup();
  await ask('live.view');
  db.state.userVersion += 1;
  await ask('live.view');
  assert.equal(db.calls.load, 2);
});

test('cache: rebuilt after 60 s regardless (expiring overrides), without a versions query', async () => {
  const { db, ask, advance } = setup();
  db.setOverrides([{ org_id: ORG, feature_key: 'live.ptz', enabled: false, limit_value: null,
    expires_at: new Date(T0 + 30e3) }]);
  assert.equal(await ask('ptz.control'), 'NOT_IN_PLAN');
  advance(59e3);
  assert.equal(await ask('ptz.control'), 'NOT_IN_PLAN', 'still cached at 59 s');
  advance(1e3);
  assert.equal(await ask('ptz.control'), 'ALLOW', 'the override expired; rebuilt at 60 s');
  assert.deepEqual({ ...db.calls }, { load: 2, versions: 1 });
});

test('cache: keyed by principal and org; LRU bounded; concurrent misses share one load; failures not cached', async () => {
  const db = fakeDb();
  let fail = true;
  const cache = createSnapshotCache({
    load: async (i) => { if (fail && i.orgId === 'o-bad') throw new Error('boom'); return db.load({ ...i, orgId: ORG }); },
    fetchVersions: (ids, uid) => db.fetchVersions(ids, uid), maxEntries: 2, clock: () => T0,
  });
  const key = (p) => ({ principalKey: p, orgId: ORG, userId: USER });
  const [a, b] = await Promise.all([cache.get(key('user:a')), cache.get(key('user:a'))]);
  assert.equal(a, b);
  assert.equal(db.calls.load, 1, 'one load for two concurrent requests');
  await cache.get(key('user:b'));
  await cache.get(key('user:c'));
  assert.equal(cache.size, 2);
  await cache.get(key('user:a'));
  assert.equal(db.calls.load, 4, 'a was evicted (least recently used)');
  await assert.rejects(cache.get({ principalKey: 'user:a', orgId: 'o-bad', userId: USER }), /boom/);
  fail = false;
  await cache.get({ principalKey: 'user:a', orgId: 'o-bad', userId: USER });
  cache.clear();
  assert.equal(cache.size, 0);
});

test('sameVersions compares orgs, platform and user exactly', () => {
  const v = { orgs: { a: '1:active:p', b: '2:active:p' }, platform: 3, user: 4 };
  assert.equal(sameVersions(v, { orgs: { b: '2:active:p', a: '1:active:p' }, platform: 3, user: 4 }), true);
  assert.equal(sameVersions(v, { ...v, platform: 4 }), false);
  assert.equal(sameVersions(v, { ...v, user: null }), false);
  assert.equal(sameVersions(v, { ...v, orgs: { a: '1:active:p' } }), false, 'an org that disappeared');
  assert.equal(sameVersions(v, { ...v, orgs: { a: '1:suspended:p', b: '2:active:p' } }), false);
});
