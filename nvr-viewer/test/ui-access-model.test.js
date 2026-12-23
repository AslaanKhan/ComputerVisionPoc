// The "give access" screen's rules (public/js/share/access-actions.js, access-model.js), without a page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTIONS, RIGHT_LEVELS, actionWords, actionsFor, actionsOf, andList, extraWords, permissionsOf, toggleAction, whyNot } from '../public/js/share/access-actions.js';
import {
  changesBetween, copyRows, eachRow, invitationBody, limitEach, limitsAfter, nothingChanged, placeWords, rowsOf, rowsProblem, summaryLines, withRow, withoutRow,
} from '../public/js/share/access-model.js';
import { firstWhat, rolesFor } from '../public/js/share/access-row.js';
import { placeTree } from '../public/js/share/access-tree.js';
import { ORG_ROLES } from '../src/policy/roles.js';
import { PERMISSIONS } from '../src/policy/permissions.js';

const ALL = { entitled: null, mine: null };
const ROLES = Object.values(ORG_ROLES).map((r) => ({ id: `r-${r.key}`, key: r.key, name: r.name, permissions: [...r.perms] }));
const NOW = Date.parse('2026-12-23T10:00:00Z');
const cam = (n, name = `Gate ${n}`) => ({ type: 'camera', id: `c${n}`, name });
const org = { type: 'org', id: 'o1', name: null };
const rows = (...list) => list.reduce(withRow, new Map());
const row = (resource, what, limits = {}, extra = {}) => ({ resource, what: typeof what === 'string' ? { roleId: `r-${what}` } : { actions: what }, limits, ...extra });
const ANA = { type: 'user', id: 'u1' };
const changes = (before, after, subjectType = 'user') => changesBetween({ before, after, subjectType, roles: ROLES, can: ALL });

test('every action stands for permissions the server knows, at a level where they act', () => {
  const levels = ['org', 'site', 'recorder', 'camera'];
  for (const a of ACTIONS) {
    a.perms.forEach((p) => assert.ok(PERMISSIONS[p], p));
    const level = PERMISSIONS[a.perms[0]].level === 'site' ? 'recorder' : PERMISSIONS[a.perms[0]].level;
    assert.ok(levels.indexOf(level) >= levels.indexOf(a.on), `${a.key} is offered on a ${a.on} but ${a.perms[0]} acts on a ${level}`);
  }
  assert.ok(!actionsFor('camera').some((a) => a.key === 'settings'));
  assert.ok(actionsFor('recorder').some((a) => a.key === 'settings'));
});

test('the usual choices are exactly the built-in roles, so no new role is needed', () => {
  assert.deepEqual(permissionsOf(['live', 'sound'], ALL), [...ORG_ROLES.live_only.perms].sort());
  assert.deepEqual(permissionsOf(['live', 'sound', 'hd', 'recordings'], ALL), [...ORG_ROLES.live_recordings.perms].sort());
});

test('ticking an action ticks what it needs; unticking takes away what needs it', () => {
  assert.deepEqual(toggleAction([], 'download', true), ['recordings', 'download']);
  assert.deepEqual(toggleAction(['live', 'move', 'recordings'], 'live', false), ['recordings']);
  assert.equal(whyNot(ACTIONS[0], { entitled: new Set(), mine: null }), 'Not in your plan');
  assert.match(whyNot(ACTIONS[0], { entitled: null, mine: new Set() }), /don't have this yourself/);
  assert.deepEqual(permissionsOf(['live'], { entitled: new Set(['live.view']), mine: null }), ['live.view']);
  assert.equal(actionWords(actionsOf(['live.view', 'playback.view'])), 'watch live and watch recordings');
  assert.equal(andList(['a', 'b', 'c']), 'a, b and c');
});

test('an invitation: everything as a role, or only the places; everything with a limit is a share', () => {
  assert.deepEqual(invitationBody(rows(row(org, 'viewer')), ALL), { roleId: 'r-viewer', access: [] });
  assert.deepEqual(invitationBody(rows(row(cam(1), 'guard'), row(cam(2), ['live'], { playbackMaxDays: 7 })), ALL), { access: [
    { resource: { type: 'camera', id: 'c1' }, roleId: 'r-guard' },
    { resource: { type: 'camera', id: 'c2' }, permissions: ['live.view', 'recorders.read'], playbackMaxDays: 7 }] });
  assert.deepEqual(invitationBody(rows(row(org, 'viewer', { playbackMaxDays: 1 })), ALL),
    { access: [{ resource: { type: 'org', id: 'o1' }, roleId: 'r-viewer', playbackMaxDays: 1 }] }, 'the limit is not lost');
});

test('changing someone sends only what changed', () => {
  const before = rowsOf({ subject: ANA, role: { id: 'r-viewer' }, roles: ROLES, orgId: 'o1', grants: [
    { id: 'g1', subject: ANA, resource: cam(1), role: { id: 'r-guard' }, validFrom: null, note: null },
    { id: 'g2', subject: ANA, resource: cam(2), role: { id: 'r-guard' }, playbackMaxDays: 7 },
    { id: 'g3', subject: ANA, resource: cam(2), role: { id: 'r-viewer' } },
    { id: 'g4', subject: { type: 'user', id: 'other' }, resource: cam(3), role: { id: 'r-viewer' } }] });
  assert.equal(before.others, 1, 'the second share of camera 2 is said, not hidden');
  assert.equal(before.rows.size, 3);
  assert.ok(nothingChanged(changes(before.rows, before.rows)));
  const after = withoutRow(withRow(before.rows, { ...before.rows.get('camera:c2'), what: { roleId: 'r-live_only' } }), 'org');
  assert.deepEqual(changes(before.rows, after), { roleId: 'r-places_only', revoke: ['g2'],
    access: [{ resource: { type: 'camera', id: 'c2' }, roleId: 'r-live_only', playbackMaxDays: 7 }] });
  assert.deepEqual(changes(before.rows, new Map()), { roleId: 'r-places_only', access: [], revoke: ['g1', 'g2'] });
});

test('a role that gives nothing is no line, and is left alone', () => {
  const before = rowsOf({ subject: ANA, role: { id: 'r-places_only' }, grants: [], roles: ROLES, orgId: 'o1' });
  assert.equal(before.rows.size, 0);
  assert.equal('roleId' in changes(before.rows, rows(row(cam(1), 'guard'))), false);
});

test('a limit put on "everything" turns the role into a limited share', () => {
  const before = rows(row(org, 'viewer'));
  assert.deepEqual(changes(before, eachRow(before, { limits: { playbackMaxDays: 1 } })), { roleId: 'r-places_only', revoke: [],
    access: [{ resource: { type: 'org', id: 'o1' }, roleId: 'r-viewer', playbackMaxDays: 1 }] });
});

test('a group has no role: everything is a share', () => {
  assert.deepEqual(changes(new Map(), rows(row(org, 'viewer')), 'group'), { access: [{ resource: { type: 'org', id: 'o1' }, roleId: 'r-viewer' }], revoke: [] });
});

test('copying leaves out what I cannot give, and never drops a limit', () => {
  const hours = { schedule: { tz: 'UTC', windows: [] } };
  const from = rows(row(cam(1), 'guard', {}, { grantId: 'g1' }), row(cam(2), 'owner'), row(cam(3), 'guard', hours));
  const copied = copyRows(from, { giveable: ROLES.filter((r) => r.key !== 'owner'), feature: (f) => f !== 'sharing.schedules' });
  assert.deepEqual([...copied.rows.keys()], ['camera:c1']);
  assert.equal(copied.rows.get('camera:c1').grantId, undefined);
  assert.deepEqual(copied.skipped, ['Gate 2', 'Gate 3']);
  assert.equal(from.get('camera:c1').grantId, 'g1', 'the source is not changed');
});

test('a limit the plan locks stays as it was', () => {
  const before = { ipAllow: ['203.0.113.0/24'] };
  assert.deepEqual(limitsAfter(before, { ipAllow: null, playbackMaxDays: 7 }, () => false), { ...before, playbackMaxDays: 7 });
  assert.deepEqual(limitsAfter(before, { ipAllow: null, playbackMaxDays: 7 }, () => true), { playbackMaxDays: 7 });
});

test('problems: no action chosen, or a mix nobody here may make a role for', () => {
  const opts = { roles: ROLES, can: ALL, canMakeRoles: false };
  assert.match(rowsProblem(rows(row(cam(1), [])), opts), /Choose what they can do on Gate 1/);
  assert.match(rowsProblem(rows(row(cam(1), ['live', 'move'])), opts), /No role has exactly/);
  assert.equal(rowsProblem(rows(row(cam(1), ['live', 'move'])), { ...opts, canMakeRoles: true }), null);
  assert.equal(rowsProblem(rows(row(cam(1), ['live', 'sound'])), opts), null);
});

test('the summary puts places with the same access together', () => {
  const lines = summaryLines('Ravi', rows(row(cam(1), ['live']), row(cam(3), ['live']), row(cam(2), ['recordings'], { playbackMaxDays: 7 }), row(org, 'admin')), ROLES, NOW);
  assert.deepEqual(lines, [{ text: 'Ravi can watch live on Gate 1 and Gate 3.', limits: '' },
    { text: 'Ravi can watch recordings on Gate 2.', limits: 'Recordings from the last 7 days' },
    { text: 'Ravi can do everything an Admin can, including managing members, shares, roles and recorders, on everything.', limits: '' }]);
  assert.equal(placeWords({ type: 'site', name: 'Main' }), 'site Main');
});

test('roles offered: running the organisation only on everything; a new place starts with the least', () => {
  const env = { roles: ROLES, giveable: ROLES, isGroup: false };
  const names = (r) => rolesFor(r, env).map((x) => x.key);
  assert.ok(names(row(org, 'viewer')).includes('owner'));
  assert.ok(!names(row(cam(1), 'viewer')).includes('admin'));
  assert.ok(!names(row(cam(1), 'viewer')).includes('places_only'));
  assert.equal(names(row(cam(1), 'admin'))[0], 'admin', 'the one it has now is there');
  assert.deepEqual(firstWhat(cam(1), env), { roleId: 'r-live_only' });
  assert.deepEqual(firstWhat(org, env), { roleId: 'r-viewer' });
  assert.deepEqual(firstWhat(cam(1), { ...env, giveable: [] }), { actions: [] });
});

test('the tree: sites, recorders, cameras; a recorder of a site not listed stands alone', () => {
  const tree = placeTree({ sites: [{ id: 's1', name: 'Main' }], recorders: [{ id: 'r1', name: 'A', siteId: 's1' }, { id: 'r2', name: 'B', siteId: 'gone' }],
    cameras: [{ id: 'c1', name: '', cameraNo: 4, recorderId: 'r1' }] });
  assert.deepEqual(tree.map((t) => t.resource.name), ['Main', 'B']);
  assert.equal(tree[0].children[0].children[0].resource.name, 'Camera 4');
});

const LOCKED = { schedule: { tz: 'UTC', windows: [{ days: [1], from: '09:00', to: '18:00' }] }, ipAllow: ['203.0.113.0/24'] };

test('the same limits for every place: each keeps its own hours and networks when the plan has locked them', () => {
  const before = rows(row(cam(1), 'guard', {}, { grantId: 'g1' }), row(cam(2), 'guard', LOCKED, { grantId: 'g2' }));
  const value = { validUntil: '2027-01-31T00:00:00.000Z', schedule: null, ipAllow: null, note: null };
  const limited = limitEach(before, value, () => false);
  assert.deepEqual(limited.get('camera:c1').limits, { validUntil: value.validUntil });
  assert.deepEqual(limited.get('camera:c2').limits, { validUntil: value.validUntil, ...LOCKED });
  assert.deepEqual(limitEach(before, value, () => true).get('camera:c2').limits, { validUntil: value.validUntil });
  const kept = limitEach(rows(row(org, 'viewer'), row(cam(1), 'guard')), value, () => true, ['org']);
  assert.deepEqual(kept.get('org').limits, {});
  const role = changes(before, withRow(before, { ...before.get('camera:c2'), what: { roleId: 'r-live_only' } }));
  assert.deepEqual(role.access, [{ resource: { type: 'camera', id: 'c2' }, roleId: 'r-live_only', ...LOCKED }]);
});

test('the summary says what a role gives beyond watching', () => {
  const boss = { id: 'r-boss', key: null, name: 'Site boss', permissions: ['live.view', 'recorders.read', 'members.manage', 'grants.manage', 'recorders.manage', 'exports.manage'] };
  const all = [...ROLES, boss];
  const [line] = summaryLines('Ravi', rows(row(org, 'boss')), all, NOW);
  assert.equal(line.text, 'Ravi can watch live on everything. The role Site boss also lets them add or remove recorders, '
    + 'delete anyone\'s saved videos, manage members and share access.');
  const [installer] = summaryLines('Ravi', rows(row(org, 'installer')), all, NOW);
  for (const words of [/The role Installer also lets them/, /add or remove recorders/, /restore settings/, /turn alerts on or off/, /manage sites/, /approve recorder certificates/]) assert.match(installer.text, words);
  // On one camera, organisation rights do nothing, so they are not claimed.
  assert.equal(summaryLines('Ravi', rows(row(cam(1), 'boss')), all, NOW)[0].text, 'Ravi can watch live on Gate 1.');
});

test('every org permission is in words, on the kinds of place where it works', () => {
  for (const [perm, p] of Object.entries(PERMISSIONS).filter(([, x]) => x.scope === 'org')) {
    const type = p.level;
    assert.ok(extraWords([perm], type).length + actionsOf([perm], type).length > 0, `${perm} is not said`);
    assert.equal(RIGHT_LEVELS.get(perm), type, perm);
  }
});
