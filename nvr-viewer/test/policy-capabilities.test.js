// T3.14: the capability document (spec §8.5) and the X-Nvr-Policy value.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCapabilities, policyVersion, legacyPolicyVersion, POLICY_HEADER } from '../src/policy/capabilities.js';
import { ORG_PERMISSION_KEYS, PLATFORM_PERMISSION_KEYS } from '../src/policy/permissions.js';
import { nextScheduleStart } from '../src/policy/schedule.js';
import { legacySnapshot } from '../src/web/legacy-snapshot.js';
import {
  ORG, NOW, MIN, DAY, ctx, grant, snapshot, user, staffUser, support,
} from './helpers/policy-fixture.js';

const VERSIONS = { orgs: { [ORG.id]: '3:active:business' }, platform: 7, user: 2 };
const doc = (principal, snap, extra = {}) => buildCapabilities({ principal, snap, ctx: ctx(extra.ctx), versions: VERSIONS,
  ...extra });
const cam = (no, recorder = 'rec-1') => ({ type: 'camera', id: `cam-${recorder.slice(4)}-${no}` });

test('legacy (auth off): everything the server allows today, so the UI is unchanged', () => {
  const snap = legacySnapshot({ now: NOW });
  const legacy = { kind: 'legacy' };
  const d = buildCapabilities({ principal: legacy, snap, ctx: ctx() });
  assert.equal(d.mode, 'legacy');
  // The lab follows NVR_APP_LAB; support.approve stays off for the platform org (decision 2026-12-22).
  assert.deepEqual(d.orgPerms, ORG_PERMISSION_KEYS.filter((k) => k !== 'lab.use' && k !== 'support.approve'));
  assert.deepEqual(d.platformPerms, [...PLATFORM_PERMISSION_KEYS]);
  assert.deepEqual([d.recorderPerms, d.cameraPerms, d.visible, d.support, d.user], [{}, {}, null, null, null]);
  assert.deepEqual(d.constraints, { playbackMaxDays: null, until: null, playbackOpen: [] });
  assert.equal(d.features['ai.lab'], false);
  assert.equal(d.featureWhyOff['ai.lab'], 'NOT_IN_PLAN');
  assert.equal(d.version, legacyPolicyVersion(snap));
  const lab = buildCapabilities({ principal: legacy, snap: legacySnapshot({ now: NOW, lab: true }), ctx: ctx() });
  assert.ok(lab.orgPerms.includes('lab.use'));
  assert.notEqual(lab.version, d.version, 'a flag change is a new version');
  assert.equal(d.org.id, 'legacy');
});

test('member: org perms from the role, extra camera perms from a grant, header fields', () => {
  const ptz = grant('user', 'u-view', { type: 'camera', id: 'cam-1-1' }, 'operator');
  const snap = snapshot({ userId: 'u-view', role: 'viewer', grants: [ptz] });
  const me = { id: 'u-view', name: 'Asha', email: 'asha@example.test', mfa: true, passwordHash: 'never shown' };
  const d = doc(user('u-view'), snap, { user: me, orgName: 'Acme', usage: { 'limit.recorders': 3 } });
  assert.equal(d.mode, 'member');
  assert.deepEqual(d.user, { id: 'u-view', name: 'Asha', email: 'asha@example.test', mfa: true });
  assert.deepEqual(d.org, { id: ORG.id, name: 'Acme', kind: 'business', plan: 'business', status: 'active' });
  assert.equal(d.support, null);
  assert.ok(d.orgPerms.includes('live.view') && !d.orgPerms.includes('ptz.control'));
  assert.deepEqual(d.recorderPerms, {}, 'the grant is on a camera');
  assert.ok(d.cameraPerms['a1b2c3d4:1'].includes('ptz.control'));
  assert.ok(!d.cameraPerms['a1b2c3d4:1'].includes('live.view'), 'only the extras beyond the org node');
  assert.equal(d.cameraPerms['a1b2c3d4:2'], undefined);
  assert.equal(d.visible, null, 'recorders.read on the org: everything is visible');
  assert.deepEqual(d.limits['limit.recorders'], { max: 25, used: 3 });
  assert.equal(d.limits['limit.playbackDays'].max, 90);
  assert.equal(d.constraints.playbackMaxDays, 90);
  assert.equal(d.version, policyVersion(VERSIONS));
  assert.deepEqual(JSON.parse(JSON.stringify(d)), d, 'plain JSON');
});

test('features: on/off with the reason; platform-only features never shown to customers', () => {
  const snap = snapshot({ userId: 'u-own', role: 'owner',
    entitlementInput: { overrides: [{ featureKey: 'live.tours', enabled: false }], switchedOff: ['live.ptz'] } });
  const d = doc(user('u-own'), snap);
  assert.equal(d.features['live.view'], true);
  assert.equal(d.features['live.tours'], false);
  assert.equal(d.featureWhyOff['live.tours'], 'NOT_IN_PLAN');
  assert.equal(d.featureWhyOff['live.ptz'], 'FEATURE_DISABLED_PLATFORM');
  assert.equal(d.featureWhyOff['live.view'], undefined);
  for (const hidden of ['ai.lab', 'tools.rpcConsole']) {
    assert.equal(hidden in d.features, false, hidden);
    assert.equal(hidden in d.featureWhyOff, false, hidden);
  }
  assert.equal(Object.keys(d.features).some((k) => k.startsWith('limit.')), false, 'limits are under limits');
  assert.ok(!d.orgPerms.includes('ptz.control') && !d.orgPerms.includes('tours.manage'), 'off features hide perms');
  assert.ok(d.orgPerms.includes('settings.restore'), 'step-up is asked for later, the control still shows');
});

test('a grant on one recorder only: nothing on the org node, the recorder listed as visible', () => {
  const g = grant('user', 'u-inst', { type: 'recorder', id: 'rec-2' }, 'installer');
  const d = doc(user('u-inst'), snapshot({ grants: [g] }));
  assert.deepEqual(d.orgPerms, []);
  assert.ok(d.recorderPerms.b2c3d4e5.includes('settings.write'));
  assert.equal(d.recorderPerms.a1b2c3d4, undefined);
  assert.deepEqual(d.cameraPerms, {}, 'the cameras inherit, no extras');
  assert.deepEqual(d.visible, { recorders: ['b2c3d4e5'] });
});

test('constraints: until is the next change (a window closing, a grant starting); playback cap', () => {
  const lunch = { tz: 'Asia/Kolkata', windows: [{ days: [2], from: '11:00', to: '13:00' }] };
  const later = grant('user', 'u-g', { type: 'camera', id: 'cam-2-1' }, 'viewer', { validFrom: NOW + 3 * DAY });
  const now = grant('user', 'u-g', cam(1), 'viewer', { schedule: lunch, playbackMaxDays: 5 });
  const d = doc(user('u-g'), snapshot({ grants: [now, later] }));
  assert.equal(d.constraints.until, NOW + 60 * MIN, 'the lunch window ends at 13:00 IST');
  assert.equal(d.constraints.playbackMaxDays, 5);
  const onlyLater = doc(user('u-g'), snapshot({ grants: [later, grant('user', 'u-g', cam(1), 'viewer')] }));
  assert.equal(onlyLater.constraints.until, NOW + 3 * DAY);
  assert.deepEqual(onlyLater.visible, { recorders: ['a1b2c3d4'] }, 'the sleeping grant shows nothing yet');
});

test('constraints.playbackOpen: a limited recorder is not hidden behind an unlimited one', () => {
  const on = (id, extra) => grant('user', 'u-g', { type: 'recorder', id }, 'viewer', extra);
  const d = doc(user('u-g'), snapshot({ grants: [on('rec-1', { playbackMaxDays: 7 }), on('rec-2')],
    entitlementInput: { overrides: [{ featureKey: 'limit.playbackDays', enabled: true, limitValue: null }] } }));
  assert.equal(d.constraints.playbackMaxDays, null, 'the most generous anywhere');
  assert.deepEqual(d.constraints.playbackOpen, ['b2c3d4e5']);
});

test('break-glass: a red banner for the staff member, and a notice for the org\'s own people', () => {
  const snap = snapshot({ userId: 'u-own', role: 'owner' });
  const glass = doc(staffUser('super_admin', { support: support('enter', { breakGlass: true }) }), snap);
  assert.equal(glass.support.breakGlass, true);
  assert.equal(Object.hasOwn(glass, 'breakGlass'), false, 'the notice is for the org, not the staff member in it');
  const notice = { at: new Date(NOW - DAY).toISOString(), staffName: 'Ravi', endedAt: new Date(NOW - DAY + 30 * MIN).toISOString() };
  const member = doc(user('u-own'), snap, { breakGlassNotice: notice });
  assert.deepEqual(member.breakGlass, notice);
  assert.equal(member.support, null);
  assert.equal(Object.hasOwn(doc(user('u-own'), snap), 'breakGlass'), false, 'no notice: no field');
  const inSession = doc(staffUser('support', { support: support('enter') }), snap, { breakGlassNotice: notice });
  assert.equal(Object.hasOwn(inSession, 'breakGlass'), false);
});

test('support sessions: the mode, the banner fields and the write mask', () => {
  const snap = snapshot();
  const ro = doc(staffUser('support', { support: support('enter') }), snap, { staffName: 'Ravi' });
  assert.equal(ro.mode, 'enter');
  assert.deepEqual(ro.support, { id: 'ss-1', mode: 'enter', via: 'platform', staffName: 'Ravi', expiresAt: new Date(NOW + 30 * MIN).toISOString(),
    writeAllowed: false, breakGlass: false });
  assert.ok(ro.orgPerms.includes('live.view') && !ro.orgPerms.includes('ptz.control'), 'writes hidden while read-only');
  assert.equal(ro.constraints.until, NOW + 30 * MIN, 'reload when the session ends');
  const rw = doc(staffUser('support', { support: support('enter', { writeAllowed: true }) }), snap);
  assert.equal(rw.support.writeAllowed, true);
  assert.ok(rw.orgPerms.includes('ptz.control'));
  assert.ok(rw.platformPerms.includes('platform.diagnostics'));
  const billing = doc(staffUser('billing', { support: support('enter', { writeAllowed: true }) }), snap);
  assert.equal(billing.support.writeAllowed, false, 'billing never writes');
  const imp = doc(staffUser('support', { support: support('impersonate') }),
    snapshot({ userId: 'u-view', role: 'viewer' }));
  assert.equal(imp.mode, 'impersonate');
  assert.deepEqual(imp.platformPerms, [], 'nothing platform while impersonating');
  assert.equal(doc(staffUser('support', { support: support('enter', { expiresAt: NOW }) }), snap).mode, 'member',
    'an expired session is no session');
});

test('guest links and API keys', () => {
  const link = { kind: 'guest', shareLink: { id: 'l-1', orgId: ORG.id, kind: 'camera',
    resource: { type: 'camera', orgId: ORG.id, cameraId: 'cam-1-2' }, perms: new Set(['live.view']),
    validUntil: NOW + DAY } };
  const g = doc(link, snapshot());
  assert.equal(g.mode, 'guest');
  assert.deepEqual([g.orgPerms, g.recorderPerms, g.cameraPerms], [[], {}, { 'a1b2c3d4:2': ['live.view'] }]);
  assert.deepEqual(g.visible, { recorders: ['a1b2c3d4'] });
  assert.equal(g.constraints.until, NOW + DAY);
  assert.equal(g.user, null);
  const key = { kind: 'apiKey', apiKey: { id: 'k-1', orgId: ORG.id, scopes: new Set(['live.view', 'members.manage']),
    siteIds: ['site-south'] } };
  const k = doc(key, snapshot());
  assert.equal(k.mode, 'apiKey');
  assert.deepEqual(k.orgPerms, []);
  assert.deepEqual(k.recorderPerms, { b2c3d4e5: ['live.view'] });
  assert.deepEqual(k.visible, { recorders: ['b2c3d4e5'] });
});

test('outside the org IP list: nothing is allowed', () => {
  const snap = snapshot({ userId: 'u-own', role: 'owner', org: { security: { ipAllowlist: ['10.0.0.0/8'] } } });
  const d = doc(user('u-own'), snap);
  assert.deepEqual([d.orgPerms, d.recorderPerms, d.cameraPerms, d.visible], [[], {}, {}, { recorders: [] }]);
  assert.equal(d.blocked, 'IP_NOT_ALLOWED', 'the reason, so the UI can say it');
  const inside = buildCapabilities({ principal: user('u-own'), snap, ctx: ctx({ ip: '10.1.2.3' }), versions: VERSIONS });
  assert.equal('blocked' in inside, false);
  assert.ok(inside.orgPerms.length > 0);
  assert.equal('blocked' in doc(user('u-own'), snapshot({ userId: 'u-own', role: 'owner' })), false, 'no list: never blocked');
});

test('policyVersion: the X-Nvr-Policy value, stable across key order, new on any change', () => {
  assert.equal(POLICY_HEADER, 'X-Nvr-Policy');
  const a = policyVersion({ orgs: { o1: '1:active:free', o2: '4:active:pro' }, platform: 3, user: 1 });
  const b = policyVersion({ orgs: { o2: '4:active:pro', o1: '1:active:free' }, platform: 3, user: 1 });
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{16}$/);
  for (const changed of [{ orgs: { o1: '2:active:free', o2: '4:active:pro' }, platform: 3, user: 1 },
    { orgs: { o1: '1:active:free', o2: '4:active:pro' }, platform: 4, user: 1 },
    { orgs: { o1: '1:active:free', o2: '4:active:pro' }, platform: 3, user: null }]) {
    assert.notEqual(policyVersion(changed), a);
  }
  assert.throws(() => buildCapabilities({ principal: user('u'), snap: snapshot(), ctx: ctx() }), /versions/);
});

test('constraints.until includes the next start of a schedule window they hold (a night shift)', () => {
  const nightShift = { tz: 'Asia/Kolkata', windows: [{ days: [1, 2, 3, 4, 5], from: '22:00', to: '06:00' }] };
  const g = grant('user', 'u-g', { type: 'site', id: 'site-south' }, 'guard', { schedule: nightShift });
  const d = doc(user('u-g'), snapshot({ grants: [g] }));
  assert.deepEqual([d.orgPerms, d.cameraPerms], [[], {}], 'nothing yet at noon');
  assert.equal(d.constraints.until, NOW + 10 * 60 * MIN, 'reload at 22:00 IST');
  const weekend = { tz: 'Asia/Kolkata', windows: [{ days: [6], from: '09:00', to: '10:00' }] };
  const sat = doc(user('u-g'), snapshot({ grants: [grant('user', 'u-g', cam(1), 'viewer', { schedule: weekend })] }));
  assert.equal(sat.constraints.until, Date.UTC(2026, 11, 26, 3, 30), 'Saturday 09:00 IST');
  const revoked = grant('user', 'u-g', cam(1), 'viewer', { schedule: nightShift, revokedAt: NOW - 1 });
  assert.equal(doc(user('u-g'), snapshot({ grants: [revoked, grant('user', 'u-g', cam(2), 'viewer')] })).constraints.until,
    null, 'a revoked grant never starts');
});

test('nextScheduleStart: the next window start, fail-closed on bad input', () => {
  const s = { tz: 'Asia/Kolkata', windows: [{ days: [2], from: '13:00', to: '14:00' }, { days: [2], from: '11:00', to: '12:30' }] };
  assert.equal(nextScheduleStart(s, NOW), NOW + 60 * MIN, 'today 13:00; the 11:00 window already started');
  assert.equal(nextScheduleStart({ tz: 'Mars/Base', windows: s.windows }, NOW), null);
  assert.equal(nextScheduleStart(null, NOW), null);
  assert.equal(nextScheduleStart({ tz: 'UTC', windows: [{ days: [9], from: '01:00', to: '02:00' }] }, NOW), null);
});
