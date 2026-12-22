import test from 'node:test';
import assert from 'node:assert/strict';
import { can } from '../src/policy/can.js';
import { platformCan, platformCanForOrg, staffCoversOrg } from '../src/policy/platform.js';
import { PLATFORM_ROLES } from '../src/policy/roles.js';
import { ORG, REF, NOW, MIN, DAY, ctx, grant, snapshot, user } from './helpers/policy-fixture.js';

const outcome = (d) => (d.allow ? 'ALLOW' : d.code);

function staff(roleKey, { orgScope = 'all', orgs = [] } = {}) {
  return { roleKey, platformPerms: PLATFORM_ROLES[roleKey].platformPerms, orgScope, orgs: new Map(orgs) };
}

function support(mode, extra = {}) {
  return { id: 'ss-1', orgId: ORG.id, mode, staffUserId: 'u-staff', writeAllowed: false, expiresAt: NOW + 30 * MIN,
    breakGlass: false, ...(mode === 'impersonate' ? { targetUserId: 'u-view' } : {}), ...extra };
}

const staffUser = (roleKey, extra = {}) => user('u-staff', { staff: staff(roleKey), ...extra });

test('support "enter": the platform role rights, read-only until elevated (table)', () => {
  const snap = snapshot();
  const cases = [
    ['support reads live', staffUser('support', { support: support('enter') }), 'live.view', REF.cam11, 'ALLOW'],
    ['support cannot write while read-only', staffUser('support', { support: support('enter') }), 'ptz.control',
      REF.cam11, 'SUPPORT_READ_ONLY'],
    ['support cannot be elevated (no elevation permission)', staffUser('support',
      { support: support('enter', { writeAllowed: true }) }), 'ptz.control', REF.cam11, 'SUPPORT_READ_ONLY'],
    ['platform admin elevated may write', staffUser('platform_admin',
      { support: support('enter', { writeAllowed: true }) }), 'ptz.control', REF.cam11, 'ALLOW'],
    ['support never gets settings.write', staffUser('support', { support: support('enter', { writeAllowed: true }) }),
      'settings.write', REF.rec1, 'PERMISSION_DENIED'],
    ['super admin elevated manages members', staffUser('super_admin',
      { support: support('enter', { writeAllowed: true }) }), 'members.manage', REF.org, 'ALLOW'],
    ['billing enters and reads members', staffUser('billing', { support: support('enter') }), 'members.read', REF.org,
      'ALLOW'],
    ['billing may only read members', staffUser('billing', { support: support('enter') }), 'live.view', REF.cam11,
      'PERMISSION_DENIED'],
    ['the auditor enters and reads the audit log', staffUser('auditor', { support: support('enter') }), 'audit.read',
      REF.org, 'ALLOW'],
    ['staff without the enter permission get nothing', staffUser('billing', { staff: { ...staff('billing'),
      platformPerms: new Set(['platform.orgs.read', 'platform.billing']) }, support: support('enter') }),
    'members.read', REF.org, 'NOT_FOUND'],
    ['a session for another org gives nothing', staffUser('support', { support: support('enter', { orgId: 'org-x' }) }),
      'live.view', REF.cam11, 'NOT_FOUND'],
    ['an expired session gives nothing', staffUser('support', { support: support('enter', { expiresAt: NOW }) }),
      'live.view', REF.cam11, 'NOT_FOUND'],
    ['no staff record, no rights', user('u-staff', { support: support('enter') }), 'live.view', REF.cam11, 'NOT_FOUND'],
    ['an unknown platform role, no rights', user('u-staff', { staff: { ...staff('support'), roleKey: 'janitor' },
      support: support('enter') }), 'live.view', REF.cam11, 'NOT_FOUND'],
  ];
  for (const [name, principal, perm, ref, want] of cases) assert.equal(outcome(can(principal, perm, ref, ctx(), snap)), want, name);
});

test('support "enter": Billing and the auditor are always read-only, even in a write-mode session', () => {
  // The staff member is also an Owner of this org, so only the mask stands between them and a write.
  const snap = snapshot({ userId: 'u-staff', role: 'owner' });
  for (const roleKey of ['billing', 'auditor']) {
    const p = staffUser(roleKey, { support: support('enter', { writeAllowed: true }) });
    assert.equal(can(p, 'ptz.control', REF.cam11, ctx(), snap).code, 'SUPPORT_READ_ONLY', roleKey);
    assert.equal(can(p, 'settings.write', REF.rec1, ctx(), snap).code, 'SUPPORT_READ_ONLY', roleKey);
    const read = can(p, 'live.view', REF.cam11, ctx(), snap);
    assert.equal(read.obligations.readOnly, true, `${roleKey}: reads say read-only`);
  }
  const elevated = staffUser('platform_admin', { support: support('enter', { writeAllowed: true }) });
  assert.equal(outcome(can(elevated, 'ptz.control', REF.cam11, ctx(), snap)), 'ALLOW', 'platform admin can be elevated');
  assert.equal(can(elevated, 'live.view', REF.cam11, ctx(), snap).obligations.readOnly, false);
});

test('support "enter": all orgs vs a chosen list (with or without the children)', () => {
  const child = { org: { parentOrgId: 'org-int' } };
  const cases = [
    ['scope all', staff('support'), {}, 'ALLOW'],
    ['listed org', staff('support', { orgScope: 'list', orgs: [[ORG.id, false]] }), {}, 'ALLOW'],
    ['unlisted org', staff('support', { orgScope: 'list', orgs: [['org-other', true]] }), {}, 'NOT_FOUND'],
    ['child of a listed parent, children included', staff('support', { orgScope: 'list', orgs: [['org-int', true]] }),
      child, 'ALLOW'],
    ['child of a listed parent, children excluded', staff('support', { orgScope: 'list', orgs: [['org-int', false]] }),
      child, 'NOT_FOUND'],
  ];
  for (const [name, st, snapInput, want] of cases) {
    const snap = snapshot({ ...snapInput, entitlementInput: snapInput.org
      ? { parent: snapshot({ org: { id: 'org-int', kind: 'integrator', planKey: 'integrator' } }).entitlements } : {} });
    const p = user('u-staff', { staff: st, support: support('enter') });
    assert.equal(outcome(can(p, 'live.view', REF.cam11, ctx(), snap)), want, name);
  }
});

test('support "enter": exempt from the org IP list, allowed into a suspended org, lease ends with the session', () => {
  const p = staffUser('support', { support: support('enter') });
  const locked = snapshot({ org: { status: 'suspended', security: { ipAllowlist: ['10.0.0.0/8'] } } });
  const d = can(p, 'live.view', REF.cam11, ctx(), locked);
  assert.equal(outcome(d), 'ALLOW');
  assert.deepEqual({ until: d.obligations.until, readOnly: d.obligations.readOnly }, { until: NOW + 30 * MIN, readOnly: true });
});

test('impersonation: the target\'s rights, read-only, never sensitive', () => {
  const snap = snapshot({ userId: 'u-view', role: 'viewer' });
  const imp = (extra = {}) => staffUser('support', { support: support('impersonate', extra) });
  const impAdmin = (extra = {}) => staffUser('platform_admin', { support: support('impersonate', extra) });
  const adminSnap = snapshot({ userId: 'u-view', role: 'admin' });
  const cases = [
    ['sees what the viewer sees', imp(), snap, 'live.view', REF.cam11, 'ALLOW'],
    ['not more than the viewer', imp(), snap, 'settings.read', REF.rec1, 'PERMISSION_DENIED'],
    ['read-only by default', imp(), adminSnap, 'settings.write', REF.rec1, 'SUPPORT_READ_ONLY'],
    ['writes once elevated (platform.impersonate.write)', impAdmin({ writeAllowed: true }), adminSnap, 'settings.write',
      REF.rec1, 'ALLOW'],
    ['support cannot be elevated', imp({ writeAllowed: true }), adminSnap, 'settings.write', REF.rec1,
      'SUPPORT_READ_ONLY'],
    ['sensitive is always refused', impAdmin({ writeAllowed: true }), adminSnap, 'settings.restore', REF.rec1,
      'PERMISSION_DENIED'],
    ['a target outside the snapshot gives nothing', imp({ targetUserId: 'u-other' }), snap, 'live.view', REF.cam11,
      'NOT_FOUND'],
    ['staff without the impersonate permission', staffUser('billing', { support: support('impersonate') }), snap,
      'live.view', REF.cam11, 'NOT_FOUND'],
    ['the staff member\'s own membership does not count', user('u-view', { staff: staff('support'),
      support: support('impersonate', { targetUserId: 'u-nobody' }) }), snap, 'live.view', REF.cam11, 'NOT_FOUND'],
  ];
  for (const [name, principal, s, perm, ref, want] of cases) assert.equal(outcome(can(principal, perm, ref, ctx(), s)), want, name);
});

test('step-up: sensitive permissions need a sign-in within 10 minutes', () => {
  const snap = snapshot({ userId: 'u-own', role: 'owner' });
  const cases = [
    ['fresh', NOW - 9 * MIN, 'ALLOW'],
    ['exactly 10 minutes', NOW - 10 * MIN, 'ALLOW'],
    ['stale', NOW - 10 * MIN - 1, 'STEP_UP_REQUIRED'],
    ['never signed in', undefined, 'STEP_UP_REQUIRED'],
  ];
  for (const [name, authAt, want] of cases) {
    const d = can(user('u-own', { authAt }), 'settings.restore', REF.rec1, ctx(), snap);
    assert.equal(outcome(d), want, name);
    if (!d.allow) assert.equal(d.status, 401);
  }
  assert.equal(outcome(can(user('u-own', { authAt: undefined }), 'settings.backup', REF.rec1, ctx(), snap)), 'ALLOW',
    'not sensitive: no step-up');
  const enter = staffUser('super_admin', { authAt: NOW - DAY, support: support('enter', { writeAllowed: true }) });
  assert.equal(can(enter, 'org.owner', REF.org, ctx(), snap).code, 'STEP_UP_REQUIRED', 'staff step up too');
});

test('API keys: their scopes on the org node, optionally limited to sites', () => {
  const key = (extra = {}) => ({ kind: 'apiKey', apiKey: { id: 'k-1', orgId: ORG.id, scopes: new Set(['live.view',
    'recorders.read', 'platform.diagnostics', 'apiKeys.manage']), ...extra } });
  const snap = snapshot();
  const cases = [
    ['a scope it has', key(), 'live.view', REF.cam21, 'ALLOW'],
    ['a scope it lacks', key(), 'playback.view', REF.cam21, 'PERMISSION_DENIED'],
    ['limited to the north site: north', key({ siteIds: ['site-north'] }), 'live.view', REF.cam11, 'ALLOW'],
    ['limited to the north site: south', key({ siteIds: ['site-north'] }), 'live.view', REF.cam21, 'NOT_FOUND'],
    ['limited to a site: not the org node', key({ siteIds: ['site-north'] }), 'recorders.read', REF.org, 'NOT_FOUND'],
    ['a key of another org', key({ orgId: 'org-other' }), 'live.view', REF.cam11, 'NOT_FOUND'],
    ['an expired key', key({ expiresAt: NOW }), 'live.view', REF.cam11, 'OUTSIDE_VALIDITY'],
    ['never a platform permission', key(), 'platform.diagnostics', null, 'PERMISSION_DENIED'],
    ['never a sensitive permission (it cannot step up)', key(), 'apiKeys.manage', REF.org, 'PERMISSION_DENIED'],
  ];
  for (const [name, principal, perm, ref, want] of cases) assert.equal(outcome(can(principal, perm, ref, ctx(), snap)), want, name);
  const off = snapshot({ org: { planKey: 'pro' } });
  assert.equal(can(key(), 'live.view', REF.cam11, ctx(), off).code, 'NOT_IN_PLAN', 'api.keys off in the plan');
  const ip = snapshot({ org: { security: { ipAllowlist: ['10.0.0.0/8'] } } });
  assert.equal(can(key(), 'live.view', REF.cam11, ctx(), ip).code, 'IP_NOT_ALLOWED', 'the org IP list applies');
});

test('guest links: the link\'s permissions on its resource only, its own window and network', () => {
  const link = (extra = {}) => ({ kind: 'guest', shareLink: { id: 'l-1', orgId: ORG.id, kind: 'camera', resource: REF.cam11,
    perms: new Set(['live.view', 'playback.view', 'settings.write']), validUntil: NOW + DAY, ...extra } });
  const snap = snapshot();
  const cases = [
    ['live on the linked camera', link(), 'live.view', REF.cam11, 'ALLOW'],
    ['another camera', link(), 'live.view', REF.cam12, 'NOT_FOUND'],
    ['not its recorder', link(), 'recorders.read', REF.rec1, 'NOT_FOUND'],
    ['a permission a link can never carry', link(), 'settings.write', REF.cam11, 'PERMISSION_DENIED'],
    ['a view link covers its cameras', link({ kind: 'view', resource: undefined,
      resources: [REF.cam11, REF.cam21] }), 'live.view',
      REF.cam21, 'ALLOW'],
    ['a link of another org', link({ orgId: 'org-other' }), 'live.view', REF.cam11, 'NOT_FOUND'],
    ['an expired link', link({ validUntil: NOW - 1 }), 'live.view', REF.cam11, 'OUTSIDE_VALIDITY'],
    ['from a network the link does not allow', link({ ipAllow: ['10.0.0.0/8'] }), 'live.view', REF.cam11,
      'IP_NOT_ALLOWED'],
    ['a link whose resource is gone', link({ resource: REF.missingRec }), 'live.view', REF.cam11, 'NOT_FOUND'],
  ];
  for (const [name, principal, perm, ref, want] of cases) assert.equal(outcome(can(principal, perm, ref, ctx(), snap)), want, name);
  const d = can(link({ playbackFrom: NOW - 2 * DAY, playbackTo: NOW - DAY }), 'playback.view', REF.cam11, ctx(), snap);
  assert.deepEqual({ ...d.obligations }, { playbackFrom: NOW - 2 * DAY, playbackTo: NOW - DAY, until: NOW + DAY,
    readOnly: false });
  const old = can(link({ playbackFrom: NOW - 400 * DAY }), 'playback.view', REF.cam11, ctx(), snap);
  assert.equal(old.obligations.playbackFrom, NOW - 90 * DAY, 'the plan still caps how far back');
  const iso = can(link({ playbackFrom: new Date(NOW - DAY).toISOString() }), 'playback.view', REF.cam11, ctx(), snap);
  assert.equal(iso.obligations.playbackFrom, NOW - DAY);
  const junk = can(link({ playbackFrom: 'soon', playbackTo: 'later' }), 'playback.view', REF.cam11, ctx(), snap);
  assert.deepEqual([junk.obligations.playbackFrom, junk.obligations.playbackTo], [NOW, 0], 'unreadable: nothing');
  const internal = snapshot({ org: { kind: 'platform', planKey: 'internal' } });
  const uncapped = can(link({ playbackFrom: NOW - 400 * DAY }), 'playback.view', REF.cam11, ctx(), internal);
  assert.equal(uncapped.obligations.playbackFrom, NOW - 400 * DAY, 'no plan cap: the link decides');
  const off = snapshot({ org: { planKey: 'free' } });
  assert.equal(can(link(), 'live.view', REF.cam11, ctx(), off).code, 'NOT_IN_PLAN', 'guest links off in the plan');
});

test('can: platform permissions go through platformCan', () => {
  const snap = snapshot({ userId: 'u-own', role: 'owner' });
  assert.equal(outcome(can(user('u-own'), 'platform.diagnostics', null, ctx(), snap)), 'PERMISSION_DENIED');
  assert.equal(outcome(can(staffUser('support'), 'platform.diagnostics', null, ctx(), snap)), 'ALLOW');
});

test('platformCan (table)', () => {
  const passkey = { amr: ['pwd', 'webauthn'] };
  const cases = [
    ['support reads orgs', staffUser('support'), 'platform.orgs.read', 'ALLOW'],
    ['not staff', user('u-own'), 'platform.orgs.read', 'PERMISSION_DENIED'],
    ['support cannot manage features', staffUser('support'), 'platform.features.manage', 'PERMISSION_DENIED'],
    ['platform admin manages features (fresh sign-in)', staffUser('platform_admin'), 'platform.features.manage', 'ALLOW'],
    ['sensitive needs a fresh sign-in', staffUser('platform_admin', { authAt: NOW - 11 * MIN }),
      'platform.features.manage', 'STEP_UP_REQUIRED'],
    ['kill switch needs a passkey', staffUser('super_admin'), 'platform.killSwitch', 'STEP_UP_REQUIRED'],
    ['kill switch with a passkey', staffUser('super_admin', passkey), 'platform.killSwitch', 'ALLOW'],
    ['break-glass with a passkey', staffUser('super_admin', passkey), 'platform.breakGlass', 'ALLOW'],
    ['staff changes need a passkey', staffUser('super_admin'), 'platform.staff.manage', 'STEP_UP_REQUIRED'],
    ['platform admin never has break-glass', staffUser('platform_admin', passkey), 'platform.breakGlass',
      'PERMISSION_DENIED'],
    ['nothing platform while impersonating', staffUser('super_admin', { support: support('impersonate') }),
      'platform.orgs.read', 'PERMISSION_DENIED'],
    ['a permission the role does not hold, even if the record claims it', user('u-staff', { staff: { ...staff('billing'),
      platformPerms: new Set(['platform.killSwitch']) }, ...passkey }), 'platform.killSwitch', 'PERMISSION_DENIED'],
    ['an API key is never staff', { kind: 'apiKey', staff: staff('super_admin') }, 'platform.orgs.read',
      'PERMISSION_DENIED'],
  ];
  for (const [name, principal, perm, want] of cases) assert.equal(outcome(platformCan(principal, perm, ctx())), want, name);
  const d = platformCan(staffUser('super_admin'), 'platform.killSwitch', ctx());
  assert.deepEqual({ status: d.status, method: d.method }, { status: 401, method: 'passkey' });
  assert.throws(() => platformCan(staffUser('support'), 'live.view', ctx()), /not a platform permission/);
});

test('platformCanForOrg and staffCoversOrg: all orgs vs a chosen list', () => {
  const listed = user('u-staff', { staff: staff('support', { orgScope: 'list', orgs: [['org-int', true], ['o-b', false]] }) });
  const cases = [
    ['all orgs', staffUser('support'), { id: 'org-any' }, 'ALLOW'],
    ['a listed org', listed, { id: 'o-b' }, 'ALLOW'],
    ['a child of a listed integrator', listed, { id: 'o-c', parentOrgId: 'org-int' }, 'ALLOW'],
    ['a child of a listed org without its children', listed, { id: 'o-d', parentOrgId: 'o-b' }, 'NOT_FOUND'],
    ['not listed', listed, { id: 'o-x' }, 'NOT_FOUND'],
  ];
  for (const [name, principal, org, want] of cases) {
    assert.equal(outcome(platformCanForOrg(principal, 'platform.orgs.enter', org, ctx())), want, name);
  }
  assert.equal(outcome(platformCanForOrg(staffUser('billing'), 'platform.orgs.enter', { id: 'o' }, ctx())), 'ALLOW');
  assert.equal(outcome(platformCanForOrg(staffUser('billing'), 'platform.impersonate', { id: 'o' }, ctx())),
    'PERMISSION_DENIED');
  assert.equal(staffCoversOrg(undefined, { id: 'o' }), false);
  assert.equal(staffCoversOrg({ orgScope: 'list' }, { id: 'o' }), false);
  assert.equal(staffCoversOrg({ orgScope: 'weird', orgs: new Map() }, { id: 'o' }), false);
});

test('decision: an unknown deny code is a programming error', async () => {
  const { deny } = await import('../src/policy/decision.js');
  assert.throws(() => deny('BOGUS'), /unknown deny code/);
  assert.deepEqual({ ...deny('STEP_UP_REQUIRED', { method: 'passkey' }) },
    { allow: false, code: 'STEP_UP_REQUIRED', status: 401, method: 'passkey' });
});
