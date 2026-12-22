// Fixes from the independent review of src/policy (2026-12-22): each test names the finding it covers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { can } from '../src/policy/can.js';
import { isFreshAuth, platformCan } from '../src/policy/platform.js';
import { apiKeyMayHold } from '../src/policy/rights.js';
import { getPermission } from '../src/policy/permissions.js';
import { computeEntitlements } from '../src/features/entitlements.js';
import { frozenMap, frozenSet } from '../src/policy/frozen.js';
import { ORG_ROLES, PLATFORM_ROLES } from '../src/policy/roles.js';
import { canDelegate } from '../src/policy/delegate.js';
import {
  ORG, REF, NOW, DAY, ctx, grant, snapshot, user, staff, support, staffUser,
} from './helpers/policy-fixture.js';

const outcome = (d) => (d.allow ? 'ALLOW' : d.code);

test('H1: a platform permission through can() respects the staff scope and the resource', () => {
  const snap = snapshot();
  const listed = user('u-staff', { amr: ['pwd', 'otp'], staff: staff('platform_admin', { orgScope: 'list', orgs: [['org-other', true]] }) });
  const admin = staffUser('platform_admin');
  const cases = [
    ['an org outside the staff list', listed, 'platform.orgs.manage', REF.org, snap, 'NOT_FOUND'],
    ['an org inside the scope', admin, 'platform.orgs.manage', REF.org, snap, 'ALLOW'],
    ['a suspended org can be restored', admin, 'platform.orgs.manage', REF.org,
      snapshot({ org: { status: 'suspended' } }), 'ALLOW'],
    ['a resource without a snapshot', admin, 'platform.orgs.manage', REF.org, null, 'PERMISSION_DENIED'],
    ['platform-wide: no resource, no snapshot', admin, 'platform.features.manage', null, null, 'ALLOW'],
    ['a resource of another org than the snapshot', admin, 'platform.orgs.manage', REF.otherOrgRec, snap, 'NOT_FOUND'],
    ['a resource missing from the tree', admin, 'platform.orgs.read', REF.missingRec, snap, 'NOT_FOUND'],
    ['not staff', user('u-own'), 'platform.orgs.read', REF.org, snap, 'PERMISSION_DENIED'],
  ];
  for (const [name, p, perm, ref, s, want] of cases) assert.equal(outcome(can(p, perm, ref, ctx(), s)), want, name);
  assert.throws(() => can(user('u-own'), 'live.view', REF.cam11, ctx(), null), /snapshot is required/);
});

test('M1 + L1: only an active org lets its own people act; staff in scope still can', () => {
  for (const status of ['suspended', 'pending_deletion', 'suspnded']) {
    const snap = snapshot({ userId: 'u-own', role: 'owner', org: { status } });
    assert.equal(can(user('u-own'), 'ptz.control', REF.cam11, ctx(), snap).code, 'ORG_SUSPENDED', status);
    assert.equal(can(user('u-nobody'), 'live.view', REF.cam11, ctx(), snap).code, 'NOT_FOUND', `${status}: outsider`);
    const entered = staffUser('support', { support: support('enter') });
    assert.equal(outcome(can(entered, 'live.view', REF.cam11, ctx(), snap)), 'ALLOW', `${status}: staff`);
  }
  // A support field on anything but a signed-in staff user is no support session.
  const key = { kind: 'apiKey', apiKey: { id: 'k-1', orgId: ORG.id, scopes: new Set(['live.view']) },
    support: support('enter'), staff: staff('super_admin') };
  const suspended = snapshot({ org: { status: 'suspended' } });
  assert.equal(can(key, 'live.view', REF.cam11, ctx(), suspended).code, 'ORG_SUSPENDED');
  // Nor is an expired session.
  const expired = staffUser('support', { support: support('enter', { expiresAt: NOW }) });
  assert.equal(can(expired, 'live.view', REF.cam11, ctx(), suspended).code, 'NOT_FOUND');
});

test('M2: support sessions need the permission in both the staff record and the built-in role', () => {
  const owner = snapshot({ userId: 'u-view', role: 'admin' });
  const record = (roleKey, perms) => ({ ...staff(roleKey), platformPerms: new Set(perms) });
  const cases = [
    ['a billing record claiming impersonation gets nothing', user('u-staff', { amr: ['pwd', 'otp'],
      staff: record('billing', ['platform.orgs.read', 'platform.impersonate', 'platform.impersonate.write']),
      support: support('impersonate', { writeAllowed: true }) }), 'settings.write', REF.rec1, 'NOT_FOUND'],
    ['support never writes while impersonating', staffUser('support', {
      support: support('impersonate', { writeAllowed: true }) }), 'settings.write', REF.rec1, 'SUPPORT_READ_ONLY'],
    ['nor does platform admin (impersonate.write is Super Admin only)', staffUser('platform_admin', {
      support: support('impersonate', { writeAllowed: true }) }), 'settings.write', REF.rec1, 'SUPPORT_READ_ONLY'],
    ['super admin may write while impersonating', staffUser('super_admin', {
      support: support('impersonate', { writeAllowed: true }) }), 'settings.write', REF.rec1, 'ALLOW'],
    ['the write permission revoked from the record: read-only at once', user('u-staff', { amr: ['pwd', 'otp'],
      staff: record('super_admin', ['platform.orgs.read', 'platform.impersonate']),
      support: support('impersonate', { writeAllowed: true }) }), 'settings.write', REF.rec1, 'SUPPORT_READ_ONLY'],
    ['support may write in an elevated enter session', staffUser('support', {
      support: support('enter', { writeAllowed: true }) }), 'ptz.control', REF.cam11, 'ALLOW'],
    ['platform admin may write in an enter session', staffUser('platform_admin', {
      support: support('enter', { writeAllowed: true }) }), 'ptz.control', REF.cam11, 'ALLOW'],
    ['enter writes need platform.orgs.enter.write, not platform.orgs.manage', user('u-staff', { amr: ['pwd', 'otp'],
      staff: record('platform_admin', ['platform.orgs.read', 'platform.orgs.enter', 'platform.orgs.manage',
        'platform.impersonate.write']),
      support: support('enter', { writeAllowed: true }) }), 'ptz.control', REF.cam11, 'SUPPORT_READ_ONLY'],
  ];
  for (const [name, p, perm, ref, want] of cases) assert.equal(outcome(can(p, perm, ref, ctx(), owner)), want, name);
  // Billing never writes, even with a record claiming the permission and an Owner membership of its own.
  const ownSnap = snapshot({ userId: 'u-staff', role: 'owner' });
  const billing = user('u-staff', { amr: ['pwd', 'otp'],
    staff: record('billing', ['platform.orgs.read', 'platform.orgs.enter', 'platform.orgs.enter.write']),
    support: support('enter', { writeAllowed: true }) });
  assert.equal(can(billing, 'ptz.control', REF.cam11, ctx(), ownSnap).code, 'SUPPORT_READ_ONLY');
  for (const roleKey of ['billing', 'auditor']) {
    assert.equal(PLATFORM_ROLES[roleKey].platformPerms.has('platform.orgs.enter.write'), false, roleKey);
  }
  for (const roleKey of ['support', 'platform_admin', 'super_admin']) {
    assert.equal(PLATFORM_ROLES[roleKey].platformPerms.has('platform.orgs.enter.write'), true, roleKey);
  }
  assert.deepEqual(Object.keys(PLATFORM_ROLES).filter((k) => PLATFORM_ROLES[k].platformPerms
    .has('platform.impersonate.write')), ['super_admin']);
});

test('M3a: outside the org IP list everything is one IP_NOT_ALLOWED, whatever the resource', () => {
  const snap = snapshot({ userId: 'u-own', role: 'owner', org: { security: { ipAllowlist: ['10.0.0.0/8'] } } });
  const key = { kind: 'apiKey', apiKey: { id: 'k-1', orgId: ORG.id, scopes: new Set(['live.view']) } };
  const imp = staffUser('platform_admin', { support: support('impersonate', { targetUserId: 'u-own' }) });
  for (const [who, p] of [['member', user('u-own')], ['outsider', user('u-nobody')], ['API key', key],
    ['impersonation', imp]]) {
    for (const [what, ref] of [['an existing camera', REF.cam11], ['a missing recorder', REF.missingRec],
      ['another org', REF.otherOrgRec], ['no resource', null]]) {
      assert.equal(can(p, 'live.view', ref, ctx(), snap).code, 'IP_NOT_ALLOWED', `${who}, ${what}`);
    }
  }
  const entered = staffUser('support', { support: support('enter') });
  assert.equal(outcome(can(entered, 'live.view', REF.cam11, ctx(), snap)), 'ALLOW', 'staff entering are exempt');
  assert.equal(outcome(can(user('u-own'), 'live.view', REF.cam11, ctx({ ip: '10.1.2.3' }), snap)), 'ALLOW');
});

test('M3b: when every right is asleep the answer comes before the feature layer', () => {
  const expired = grant('user', 'u-g', { type: 'camera', id: 'cam-1-1' }, 'viewer', { validUntil: NOW - DAY });
  const snap = snapshot({ grants: [expired],
    entitlementInput: { overrides: [{ featureKey: 'live.hd', enabled: false }] } });
  assert.equal(can(user('u-g'), 'live.hd', REF.cam11, ctx(), snap).code, 'OUTSIDE_VALIDITY', 'held: the real reason');
  assert.equal(can(user('u-g'), 'ptz.control', REF.cam11, ctx(), snap).code, 'NOT_FOUND', 'not held: nothing');
});

test('M3c: a grant or key that ended more than 30 days ago is gone', () => {
  const ended = (days) => grant('user', 'u-g', { type: 'camera', id: 'cam-1-1' }, 'viewer',
    { validUntil: NOW - days * DAY });
  assert.equal(can(user('u-g'), 'live.view', REF.cam11, ctx(), snapshot({ grants: [ended(29)] })).code,
    'OUTSIDE_VALIDITY');
  assert.equal(can(user('u-g'), 'live.view', REF.cam11, ctx(), snapshot({ grants: [ended(31)] })).code, 'NOT_FOUND');
  const key = (expiresAt) => ({ kind: 'apiKey', apiKey: { id: 'k-1', orgId: ORG.id, scopes: new Set(['live.view']),
    expiresAt } });
  assert.equal(can(key(NOW - 31 * DAY), 'live.view', REF.cam11, ctx(), snapshot()).code, 'NOT_FOUND');
  assert.equal(can(key(NOW - DAY), 'live.view', REF.cam11, ctx(), snapshot()).code, 'OUTSIDE_VALIDITY');
});

test('L2: a non-finite limit or cap counts as 0, never as no limit', () => {
  const ent = (limitValue) => computeEntitlements({ org: ORG, now: NOW,
    overrides: [{ featureKey: 'limit.playbackDays', enabled: true, limitValue }] }).get('limit.playbackDays').limit;
  assert.deepEqual([ent(NaN), ent(Infinity), ent(-1), ent('30'), ent(null), ent(30)], [0, 0, 0, 0, null, 30]);
  const plan = (limit) => computeEntitlements({ org: ORG, now: NOW,
    planFeatures: new Map([['limit.playbackDays', { enabled: true, limit }]]) }).get('limit.playbackDays').limit;
  assert.deepEqual([plan(NaN), plan(null), plan(7)], [0, null, 7]);

  const capped = grant('user', 'u-g', { type: 'camera', id: 'cam-1-1' }, 'viewer', { playbackMaxDays: NaN });
  const d = can(user('u-g'), 'playback.view', REF.cam11, ctx(), snapshot({ grants: [capped] }));
  assert.equal(d.obligations.playbackFrom, NOW, 'a NaN grant cap shows nothing old');
  const snap = snapshot({ userId: 'u-own', role: 'owner' });
  const bad = new Map(snap.entitlements);
  bad.set('limit.playbackDays', { enabled: true, limit: NaN, source: 'plan' });
  const e = can(user('u-own'), 'playback.view', REF.cam11, ctx(), { ...snap, entitlements: bad });
  assert.equal(e.obligations.playbackFrom, NOW, 'a NaN plan limit shows nothing old');
});

test('L3: a sign-in time in the future is not a fresh sign-in', () => {
  const snap = snapshot({ userId: 'u-own', role: 'owner' });
  assert.equal(can(user('u-own', { authAt: NOW + 60e3 }), 'settings.restore', REF.rec1, ctx(), snap).code,
    'STEP_UP_REQUIRED');
  assert.equal(isFreshAuth({ authAt: NOW }, NOW), true);
});

test('L4: grants stop working when the org loses the sharing feature behind them', () => {
  const off = (...keys) => ({ overrides: keys.map((featureKey) => ({ featureKey, enabled: false })) });
  const userGrant = grant('user', 'u-g', { type: 'camera', id: 'cam-1-1' }, 'viewer');
  const memberGrant = grant('user', 'u-view', { type: 'recorder', id: 'rec-1' }, 'operator');
  const groupGrant = grant('group', 'grp-1', { type: 'camera', id: 'cam-1-1' }, 'viewer');
  const orgGrant = grant('org', 'org-partner', { type: 'camera', id: 'cam-1-1' }, 'viewer');
  const snap = (entitlementInput) => snapshot({ userId: 'u-view', role: 'viewer', groupIds: ['grp-1'],
    grants: [userGrant, memberGrant, groupGrant, orgGrant], subjectOrgPerms: [['org-partner', new Set(['live.view'])]],
    entitlementInput });
  const cases = [
    ['all on: an outside user', user('u-g'), snapshot({ grants: [userGrant] }), 'live.view', REF.cam11, 'ALLOW'],
    ['crossOrg off: an outside user', user('u-g'), snapshot({ grants: [userGrant],
      entitlementInput: off('sharing.crossOrg') }), 'live.view', REF.cam11, 'NOT_FOUND'],
    ['crossOrg off: org grants stop', user('u-p'), snapshot({ grants: [orgGrant],
      subjectOrgPerms: [['org-partner', new Set(['live.view'])]], entitlementInput: off('sharing.crossOrg') }),
    'live.view', REF.cam11, 'NOT_FOUND'],
    ['crossOrg off: a member\'s grant still works', user('u-view'), snap(off('sharing.crossOrg')), 'ptz.control',
      REF.cam11, 'ALLOW'],
    ['grants off: a member\'s grant stops', user('u-view'), snap(off('sharing.grants')), 'ptz.control', REF.cam11,
      'PERMISSION_DENIED'],
    ['grants off: the membership role still works', user('u-view'), snap(off('sharing.grants')), 'live.view',
      REF.cam11, 'ALLOW'],
  ];
  for (const [name, p, s, perm, ref, want] of cases) assert.equal(outcome(can(p, perm, ref, ctx(), s)), want, name);
  // Groups hold only the org's own members, so a group grant adds to an active membership: a live_only
  // member gets playback.view on that camera only through the group's viewer grant.
  const groupOnly = snapshot({ userId: 'u-x', role: 'live_only', groupIds: ['grp-1'], grants: [groupGrant] });
  assert.equal(outcome(can(user('u-x'), 'playback.view', REF.cam11, ctx(), groupOnly)), 'ALLOW', 'group grant');
  const groupOff = snapshot({ userId: 'u-x', role: 'live_only', groupIds: ['grp-1'], grants: [groupGrant],
    entitlementInput: off('sharing.grants') });
  assert.equal(outcome(can(user('u-x'), 'playback.view', REF.cam11, ctx(), groupOff)), 'PERMISSION_DENIED',
    'group grant off');
});

test('L5: a share link works only on a camera, with the permissions of its kind', () => {
  const link = (kind, resource, perms = ['live.view', 'playback.view', 'exports.download', 'evidence.download']) => ({
    kind: 'guest', shareLink: { id: 'l-1', orgId: ORG.id, kind, resource, perms: new Set(perms),
      item: { type: kind, id: 'item-1' }, validUntil: NOW + DAY } });
  // A clip or evidence link is judged on its own item, under its camera (policy-link-items.test.js).
  const item = (type) => ({ ...REF.cam11, type, [type === 'clip' ? 'clipId' : 'evidenceId']: 'item-1' });
  const snap = snapshot();
  const cases = [
    ['a camera link: live', link('camera', REF.cam11), 'live.view', 'ALLOW'],
    ['a camera link: not downloads', link('camera', REF.cam11), 'exports.download', 'PERMISSION_DENIED'],
    ['an org ref gets nothing', link('camera', REF.org), 'live.view', 'NOT_FOUND'],
    ['a site ref gets nothing', link('camera', REF.north), 'live.view', 'NOT_FOUND'],
    ['a recorder ref gets nothing', link('camera', REF.rec1), 'live.view', 'NOT_FOUND'],
    ['a clip link: not on its camera', link('clip', REF.cam11), 'exports.download', 'NOT_FOUND'],
    ['a clip link: no live', link('clip', REF.cam11), 'live.view', 'NOT_FOUND'],
    ['an evidence link: not on its camera', link('evidence', REF.cam11), 'evidence.download', 'NOT_FOUND'],
    ['an evidence link: no playback', link('evidence', REF.cam11), 'playback.view', 'NOT_FOUND'],
    ['an unknown kind gets nothing', link('folder', REF.cam11), 'live.view', 'NOT_FOUND'],
    ['no kind gets nothing', link(undefined, REF.cam11), 'live.view', 'NOT_FOUND'],
  ];
  for (const [name, p, perm, want] of cases) assert.equal(outcome(can(p, perm, REF.cam11, ctx(), snap)), want, name);
  const onItem = [
    ['a clip link: only its download', link('clip', REF.cam11), 'exports.download', item('clip'), 'ALLOW'],
    ['a clip link: no live on its clip', link('clip', REF.cam11), 'live.view', item('clip'), 'PERMISSION_DENIED'],
    ['an evidence link: only its download', link('evidence', REF.cam11), 'evidence.download', item('evidence'), 'ALLOW'],
    ['an evidence link: no playback on its pack', link('evidence', REF.cam11), 'playback.view', item('evidence'), 'PERMISSION_DENIED'],
  ];
  for (const [name, p, perm, ref, want] of onItem) assert.equal(outcome(can(p, perm, ref, ctx(), snap)), want, name);
});

test('L8: API keys never hold management or sensitive permissions', () => {
  const managed = ['members.manage', 'groups.manage', 'roles.manage', 'grants.manage', 'grants.crossOrg',
    'shareLinks.manage', 'apiKeys.manage', 'org.settings', 'org.owner', 'billing.manage', 'customers.manage',
    'support.approve', 'settings.restore'];
  const key = { kind: 'apiKey', apiKey: { id: 'k-1', orgId: ORG.id, scopes: new Set([...managed, 'live.view']) } };
  const snap = snapshot({ org: { kind: 'platform', planKey: 'internal' } });
  for (const perm of managed) {
    assert.equal(apiKeyMayHold(perm), false, perm);
    const ref = getPermission(perm).level === 'recorder' ? REF.rec1 : REF.org;
    assert.equal(can(key, perm, ref, ctx(), snap).allow, false, perm);
  }
  assert.equal(apiKeyMayHold('live.view'), true);
  assert.equal(apiKeyMayHold('platform.orgs.read'), false);
  assert.equal(apiKeyMayHold('constructor'), false);
  assert.equal(outcome(can(key, 'live.view', REF.cam11, ctx(), snap)), 'ALLOW');
});

test('L6: read-only sets and maps cannot be changed, not even through the prototypes', () => {
  const role = ORG_ROLES.viewer.perms;
  const ent = computeEntitlements({ org: ORG, now: NOW });
  for (const [name, fn] of [
    ['Set#add', () => Set.prototype.add.call(role, 'org.owner')],
    ['Set#delete', () => Set.prototype.delete.call(role, 'live.view')],
    ['Set#clear', () => Set.prototype.clear.call(frozenSet([1]))],
    ['Map#set', () => Map.prototype.set.call(ent, 'live.view', { enabled: false })],
    ['Map#delete', () => Map.prototype.delete.call(frozenMap([['a', 1]]), 'a')],
    ['add', () => role.add('org.owner')],
    ['set', () => ent.set('live.view', {})],
  ]) assert.throws(fn, TypeError, name);
  assert.equal(role.has('org.owner'), false);
  assert.equal(ent.get('live.view').enabled, true);

  const s = frozenSet(['a', 'b']);
  assert.deepEqual([s.size, s.has('a'), s.has('z'), [...s], [...s.values()], [...s.keys()]],
    [2, true, false, ['a', 'b'], ['a', 'b'], ['a', 'b']]);
  assert.deepEqual([...s.entries()], [['a', 'a'], ['b', 'b']]);
  const seen = [];
  s.forEach((v) => seen.push(v));
  assert.deepEqual(seen, ['a', 'b']);
  assert.deepEqual([...new Set(s)], ['a', 'b'], 'copies into a real Set');
  const m = frozenMap([['k', 1]]);
  assert.deepEqual([m.size, m.get('k'), m.has('k'), m.get('z'), [...m], [...m.keys()], [...m.values()]],
    [1, 1, true, undefined, [['k', 1]], ['k'], [1]]);
  const mSeen = [];
  m.forEach((v, k) => mSeen.push([k, v]));
  assert.deepEqual(mSeen, [['k', 1]]);
  assert.ok(Object.isFrozen(s) && Object.isFrozen(m));
});

test('L9: canDelegate: a role or grant you give must be within your own rights', () => {
  const op = ORG_ROLES.operator.perms;
  assert.deepEqual({ ...canDelegate(op, ORG_ROLES.viewer.perms) }, { ok: true, missing: [] });
  const up = canDelegate(ORG_ROLES.viewer.perms, ['live.view', 'ptz.control', 'ptz.control', 'members.manage']);
  assert.deepEqual({ ok: up.ok, missing: [...up.missing] }, { ok: false, missing: ['ptz.control', 'members.manage'] });
  assert.equal(canDelegate(new Set(['platform.orgs.read']), ['platform.orgs.read']).ok, false,
    'platform permissions are never given through an org role or grant');
  assert.equal(canDelegate(op, []).ok, true);
  assert.throws(() => canDelegate(op, ['live.teleport']), /unknown permission/);
  assert.ok(Object.isFrozen(up) && Object.isFrozen(up.missing));
});

test('passkey rules fall back to TOTP behind a flag while passkeys are unavailable (no domain yet)', () => {
  const otp = staffUser('super_admin', { amr: ['pwd', 'otp'] });
  const pwd = staffUser('super_admin', { amr: ['pwd'] });
  const d = (p, c) => platformCan(p, 'platform.killSwitch', c);
  assert.deepEqual({ ...d(otp, ctx()) }, { allow: false, code: 'STEP_UP_REQUIRED', status: 401, method: 'passkey' },
    'flag off: only a passkey will do');
  assert.equal(outcome(d(otp, ctx({ totpForPasskey: true }))), 'ALLOW', 'flag on: TOTP will do');
  assert.deepEqual({ ...d(pwd, ctx({ totpForPasskey: true })) },
    { allow: false, code: 'STEP_UP_REQUIRED', status: 401, method: 'totp' }, 'flag on: a password alone will not');
  assert.equal(outcome(d(staffUser('super_admin', { amr: ['webauthn'] }), ctx({ totpForPasskey: true }))), 'ALLOW',
    'a passkey always does');
  assert.equal(outcome(can(otp, 'platform.breakGlass', REF.org, ctx({ totpForPasskey: true }), snapshot())), 'ALLOW');
  assert.equal(outcome(d(otp, ctx({ totpForPasskey: 'yes' }))), 'STEP_UP_REQUIRED', 'only true turns it on');
});
