import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PERMISSIONS, PERMISSION_KEYS, ORG_PERMISSION_KEYS, PLATFORM_PERMISSION_KEYS, RESOURCE_LEVELS, getPermission,
} from '../src/policy/permissions.js';
import { ORG_ROLES, PLATFORM_ROLES, getOrgRole, getPlatformRole } from '../src/policy/roles.js';

const KEY_RE = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)*$/;
const ROLE_KEY_RE = /^[a-z][a-z0-9_]{1,30}$/;

test('permissions: every key is unique, well formed and matches its entry', () => {
  assert.equal(new Set(PERMISSION_KEYS).size, PERMISSION_KEYS.length);
  for (const key of PERMISSION_KEYS) {
    const p = PERMISSIONS[key];
    assert.match(key, KEY_RE, key);
    assert.equal(p.key, key);
    assert.ok(['org', 'platform'].includes(p.scope), key);
    assert.ok(RESOURCE_LEVELS.includes(p.level), key);
    assert.equal(typeof p.isWrite, 'boolean', key);
    assert.equal(typeof p.isSensitive, 'boolean', key);
    assert.ok(p.description.length > 3, key);
    assert.ok(p.feature === null || KEY_RE.test(p.feature), key);
    assert.ok(Object.isFrozen(p), key);
  }
  assert.ok(Object.isFrozen(PERMISSIONS));
  assert.ok(Object.isFrozen(PERMISSION_KEYS));
});

test('permissions: org and platform keys partition the catalogue', () => {
  assert.equal(ORG_PERMISSION_KEYS.length + PLATFORM_PERMISSION_KEYS.length, PERMISSION_KEYS.length);
  for (const key of PLATFORM_PERMISSION_KEYS) {
    assert.ok(key.startsWith('platform.'), key);
    assert.equal(PERMISSIONS[key].feature, null, key);
  }
  for (const key of ORG_PERMISSION_KEYS) assert.ok(!key.startsWith('platform.'), key);
});

test('permissions: spot checks against the spec tables (§7.1, §7.2)', () => {
  const cases = [
    // key, level, feature, write, sensitive
    ['recorders.read', 'recorder', null, false, false],
    ['live.view', 'camera', 'live.view', false, false],
    ['ptz.control', 'camera', 'live.ptz', true, false],
    ['settings.restore', 'recorder', 'settings.backup', true, true],
    ['recorders.manage', 'site', null, true, false],
    ['recorders.approveCertificate', 'recorder', 'recorders.autoConnect', true, true],
    ['org.owner', 'org', null, true, true],
    ['lab.use', 'org', 'ai.lab', false, false],
    ['support.approve', 'org', 'support.approvalRequired', true, false],
    ['apiKeys.manage', 'org', 'api.keys', true, true],
  ];
  for (const [key, level, feature, isWrite, isSensitive] of cases) {
    const p = PERMISSIONS[key];
    assert.deepEqual(
      { level: p.level, feature: p.feature, isWrite: p.isWrite, isSensitive: p.isSensitive },
      { level, feature, isWrite, isSensitive },
      key,
    );
  }
  const sensitivePlatform = ['platform.orgs.manage', 'platform.orgs.delete', 'platform.impersonate',
    'platform.impersonate.write', 'platform.orgs.enter.write', 'platform.features.manage', 'platform.killSwitch', 'platform.staff.manage',
    'platform.breakGlass'];
  for (const key of PLATFORM_PERMISSION_KEYS) {
    assert.equal(PERMISSIONS[key].isSensitive, sensitivePlatform.includes(key), key);
  }
  assert.equal(ORG_PERMISSION_KEYS.length, 51);
  assert.equal(PLATFORM_PERMISSION_KEYS.length, 14);
});

test('permissions: getPermission throws on an unknown key (a programming error)', () => {
  assert.equal(getPermission('live.view').key, 'live.view');
  assert.throws(() => getPermission('live.nope'), /unknown permission/);
  assert.throws(() => getPermission('__proto__'), /unknown permission/);
  assert.throws(() => getPermission(undefined), /unknown permission/);
});

test('roles: org templates use only known org permissions; keys are unique and well formed', () => {
  const keys = Object.keys(ORG_ROLES);
  assert.deepEqual(keys, ['owner', 'admin', 'operator', 'viewer', 'guard', 'installer', 'live_only',
    'live_recordings']);
  for (const key of keys) {
    const role = ORG_ROLES[key];
    assert.match(key, ROLE_KEY_RE);
    assert.equal(role.key, key);
    assert.equal(role.scope, 'org');
    assert.equal(typeof role.perms.has, 'function');
    for (const perm of role.perms) {
      assert.ok(PERMISSIONS[perm], `${key}: ${perm} not in the catalogue`);
      assert.equal(PERMISSIONS[perm].scope, 'org', `${key}: platform permission ${perm} in an org role`);
    }
    assert.ok(Object.isFrozen(role));
    assert.throws(() => role.perms.add('org.owner'), /read-only/);
  }
});

test('roles: Owner holds every org permission; Admin all but org.owner and billing.manage', () => {
  assert.deepEqual([...ORG_ROLES.owner.perms].sort(), [...ORG_PERMISSION_KEYS].sort());
  const adminExpected = ORG_PERMISSION_KEYS.filter((k) => k !== 'org.owner' && k !== 'billing.manage');
  assert.deepEqual([...ORG_ROLES.admin.perms].sort(), [...adminExpected].sort());
});

test('roles: the smaller templates match §7.3', () => {
  const has = (role, perms) => perms.every((p) => ORG_ROLES[role].perms.has(p));
  assert.ok(has('operator', ['live.view', 'live.hd', 'live.lowLatency', 'live.audio', 'exports.create',
    'evidence.download', 'views.manage', 'tours.manage', 'recorders.reconnect']));
  assert.ok(!ORG_ROLES.operator.perms.has('settings.write'));
  assert.equal(ORG_ROLES.viewer.perms.size, 12);
  assert.ok(![...ORG_ROLES.viewer.perms].some((p) => PERMISSIONS[p].isWrite), 'viewer has no write');
  assert.equal(ORG_ROLES.guard.perms.size, 11);
  assert.ok(!ORG_ROLES.guard.perms.has('live.hd'));
  assert.ok(has('installer', ['recorders.manage', 'settings.restore', 'sites.manage']));
  assert.deepEqual([...ORG_ROLES.live_only.perms].sort(), ['live.audio', 'live.view', 'recorders.read']);
  assert.equal(ORG_ROLES.live_recordings.perms.size, 7);
});

test('roles: platform roles hold only platform permissions; entering rights are org permissions', () => {
  const keys = Object.keys(PLATFORM_ROLES);
  assert.deepEqual(keys, ['super_admin', 'platform_admin', 'support', 'billing', 'auditor']);
  for (const key of keys) {
    const role = PLATFORM_ROLES[key];
    assert.match(key, ROLE_KEY_RE);
    assert.equal(role.scope, 'platform');
    for (const perm of role.platformPerms) assert.equal(PERMISSIONS[perm]?.scope, 'platform', `${key}: ${perm}`);
    for (const perm of role.enterPerms) assert.equal(PERMISSIONS[perm]?.scope, 'org', `${key}: ${perm}`);
    assert.ok(Object.isFrozen(role));
  }
  assert.deepEqual([...PLATFORM_ROLES.super_admin.platformPerms].sort(), [...PLATFORM_PERMISSION_KEYS].sort());
  for (const p of ['platform.staff.manage', 'platform.killSwitch', 'platform.breakGlass']) {
    assert.ok(!PLATFORM_ROLES.platform_admin.platformPerms.has(p), p);
  }
  assert.equal(PLATFORM_ROLES.platform_admin.platformPerms.size, 10);
  assert.deepEqual([...PLATFORM_ROLES.super_admin.enterPerms].sort(), [...ORG_ROLES.owner.perms].sort());
  assert.ok(!PLATFORM_ROLES.platform_admin.enterPerms.has('org.owner'));
  assert.deepEqual([...PLATFORM_ROLES.support.enterPerms].sort(), [...ORG_ROLES.operator.perms].sort());
  assert.deepEqual([...PLATFORM_ROLES.billing.enterPerms], ['members.read']);
  assert.ok(PLATFORM_ROLES.auditor.enterPerms.has('audit.read'));
  assert.ok(![...PLATFORM_ROLES.auditor.enterPerms].some((p) => PERMISSIONS[p].isWrite), 'auditor is read-only');
});

test('roles: Billing and the auditor may enter an org, always read-only (decision 2026-12-22)', () => {
  for (const key of ['billing', 'auditor']) {
    assert.ok(PLATFORM_ROLES[key].platformPerms.has('platform.orgs.enter'), key);
    assert.equal(PLATFORM_ROLES[key].enterReadOnly, true, key);
  }
  assert.deepEqual([...PLATFORM_ROLES.billing.platformPerms].sort(),
    ['platform.billing', 'platform.orgs.enter', 'platform.orgs.read']);
  assert.deepEqual([...PLATFORM_ROLES.auditor.platformPerms].sort(),
    ['platform.audit.read', 'platform.orgs.enter', 'platform.orgs.read']);
  for (const key of ['super_admin', 'platform_admin', 'support']) assert.equal(PLATFORM_ROLES[key].enterReadOnly, false, key);
});

test('roles: lookups refuse unknown and inherited keys', () => {
  assert.equal(getOrgRole('viewer').key, 'viewer');
  assert.equal(getOrgRole('nope'), null);
  assert.equal(getOrgRole('constructor'), null);
  assert.equal(getPlatformRole('support').key, 'support');
  assert.equal(getPlatformRole('toString'), null);
});
