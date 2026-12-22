import test from 'node:test';
import assert from 'node:assert/strict';
import { FEATURES, FEATURE_KEYS } from '../src/features/catalogue.js';
import { PLANS, PLAN_KEYS } from '../src/features/plans.js';
import { assertRequiresGraph, unmetRequires } from '../src/features/graph.js';
import {
  ceilingFor, dependentsOf, planToggle, requiresClosure, toggleEffects,
} from '../src/features/dependencies.js';
import { computeEntitlements } from '../src/features/entitlements.js';

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);

test('catalogue: every entry shows what it needs and what needs it', () => {
  assert.deepEqual(FEATURES['sharing.grants'].requiredBy, ['sharing.schedules', 'sharing.crossOrg']);
  assert.deepEqual(FEATURES['audit.log'].requiredBy, ['audit.export']);
  assert.deepEqual(FEATURES['audit.export'].requiredBy, []);
  assert.deepEqual(FEATURES['live.view'].requiredBy, []);
  for (const key of FEATURE_KEYS) {
    const f = FEATURES[key];
    assert.ok(Object.isFrozen(f.requiredBy), key);
    for (const r of f.requires) assert.ok(FEATURES[r].requiredBy.includes(key), `${r} should list ${key}`);
    for (const d of f.requiredBy) assert.ok(FEATURES[d].requires.includes(key), `${d} should require ${key}`);
  }
});

test('requiresClosure and dependentsOf are transitive', () => {
  assert.deepEqual(requiresClosure('settings.writeCpplus'), ['settings.write']);
  assert.deepEqual(requiresClosure('live.view'), []);
  assert.deepEqual(dependentsOf('settings.write'), ['settings.writeCpplus']);
  assert.deepEqual(dependentsOf('sharing.grants'), ['sharing.schedules', 'sharing.crossOrg']);
  assert.throws(() => requiresClosure('live.teleport'), /unknown feature/);
  assert.throws(() => dependentsOf('constructor'), /unknown feature/);
  assert.ok(Object.isFrozen(requiresClosure('audit.export')));
});

test('graph checks: transitive closures, cycles and unknown keys on a made-up catalogue', () => {
  const ok = { a: { requires: [] }, b: { requires: ['a'] }, c: { requires: ['b'] }, d: { requires: ['b', 'a'] } };
  assert.doesNotThrow(() => assertRequiresGraph(ok));
  assert.throws(() => assertRequiresGraph({ a: { requires: ['b'] }, b: { requires: ['a'] } }), /cycle: a -> b -> a/);
  assert.throws(() => assertRequiresGraph({ a: { requires: ['a'] } }), /cycle: a -> a/);
  assert.throws(() => assertRequiresGraph({ a: { requires: ['zz'] } }), /a requires unknown feature zz/);
});

test('unmetRequires: a switch is never on with what it needs off', () => {
  const graph = { a: { requires: [] }, b: { requires: ['a'] } };
  assert.deepEqual(unmetRequires(new Map([['a', true], ['b', true]]), graph), []);
  assert.deepEqual(unmetRequires(new Map([['a', false], ['b', true]]), graph), [['b', 'a']]);
  assert.deepEqual(unmetRequires(new Map([['b', { enabled: true }]]), graph), [['b', 'a']]);
  for (const key of PLAN_KEYS) assert.deepEqual(unmetRequires(PLANS[key].features, FEATURES), [], key);
});

test('toggleEffects: what the admin screen says before the click', () => {
  assert.deepEqual(toggleEffects('sharing.schedules'), { onAlsoTurnsOn: ['sharing.grants'], offAlsoTurnsOff: [] });
  assert.deepEqual(toggleEffects('sharing.grants'),
    { onAlsoTurnsOn: [], offAlsoTurnsOff: ['sharing.schedules', 'sharing.crossOrg'] });
});

const NONE = new Map();
const freePlan = Object.fromEntries([...PLANS.free.features].map(([k, v]) => [k, v.enabled]));

test('planToggle: turning a switch on turns on what it needs', () => {
  const r = planToggle({ current: freePlan, key: 'sharing.schedules', on: true, ceiling: NONE });
  assert.equal(r.ok, true);
  assert.equal(r.next['sharing.schedules'], true);
  assert.equal(r.next['sharing.grants'], true);
  assert.deepEqual(r.changes, [{ key: 'sharing.grants', on: true, reason: 'required', cause: 'sharing.schedules' }]);
  assert.equal(r.needsConfirmation, true);
  assert.equal(freePlan['sharing.grants'], false, 'the input is not changed');
  assert.ok(Object.isFrozen(r) && Object.isFrozen(r.next) && Object.isFrozen(r.changes));
  assert.deepEqual(unmetRequires(new Map(Object.entries(r.next)), FEATURES), []);
});

test('planToggle: turning a switch off turns off everything that needs it, and says so', () => {
  const current = { ...freePlan, 'sharing.grants': true, 'sharing.schedules': true, 'sharing.crossOrg': true };
  const r = planToggle({ current, key: 'sharing.grants', on: false, ceiling: NONE });
  assert.equal(r.ok, true);
  assert.deepEqual([r.next['sharing.grants'], r.next['sharing.schedules'], r.next['sharing.crossOrg']],
    [false, false, false]);
  assert.deepEqual(r.changes, [
    { key: 'sharing.schedules', on: false, reason: 'dependent', cause: 'sharing.grants' },
    { key: 'sharing.crossOrg', on: false, reason: 'dependent', cause: 'sharing.grants' },
  ]);
  assert.equal(r.needsConfirmation, true);
});

test('planToggle: nothing else to change, no confirmation; Maps and entitlement values are read too', () => {
  const r = planToggle({ current: freePlan, key: 'live.hd', on: true, ceiling: NONE });
  assert.deepEqual([r.ok, r.changes.length, r.needsConfirmation, r.next['live.hd']], [true, 0, false, true]);
  const asMap = new Map(Object.entries(freePlan).map(([k, v]) => [k, { enabled: v }]));
  const m = planToggle({ current: asMap, key: 'audit.export', on: true, ceiling: NONE });
  assert.deepEqual(m.changes.map((c) => c.key), ['audit.log']);
  const off = planToggle({ current: freePlan, key: 'audit.log', on: false, ceiling: NONE });
  assert.deepEqual(off.changes, [], 'a dependent that is already off is not a change');
  assert.throws(() => planToggle({ current: freePlan, key: 'live.teleport', on: true, ceiling: NONE }), /unknown feature/);
  assert.throws(() => planToggle({ current: freePlan, key: 'live.hd', on: 'yes', ceiling: NONE }), /on must be a boolean/);
});

test('planToggle: a blocked switch, or a blocked switch it needs, refuses the whole change', () => {
  const cases = [
    ['the switch itself is killed', { 'audit.export': 'killswitch' }, 'audit.export', 'FEATURE_BLOCKED', 'audit.export',
      'killswitch'],
    ['what it needs is above the parent', { 'audit.log': 'parent' }, 'audit.export', 'REQUIRED_FEATURE_BLOCKED',
      'audit.log', 'parent'],
    ['platform-only', { 'ai.lab': 'platformOnly' }, 'ai.lab', 'FEATURE_BLOCKED', 'ai.lab', 'platformOnly'],
  ];
  for (const [name, blocked, key, code, blocker, blockedBy] of cases) {
    const r = planToggle({ current: freePlan, key, on: true, ceiling: new Map(Object.entries(blocked)) });
    assert.deepEqual({ ...r }, { ok: false, key, code, blocker, blockedBy }, name);
  }
  const off = planToggle({ current: { ...freePlan, 'audit.log': true }, key: 'audit.log', on: false,
    ceiling: new Map([['audit.log', 'killswitch']]) });
  assert.equal(off.ok, true, 'turning off is never blocked');
});

test('planToggle: the ceiling is required; unmet requirements already there are repaired', () => {
  assert.throws(() => planToggle({ current: freePlan, key: 'live.hd', on: true }), /ceiling is required/);
  assert.throws(() => planToggle({ current: freePlan, key: 'live.hd', on: true, ceiling: {} }), /ceiling is required/);
  const broken = { ...freePlan, 'audit.export': true, 'audit.log': false, 'sharing.schedules': true,
    'sharing.grants': false };
  const r = planToggle({ current: broken, key: 'live.hd', on: true, ceiling: NONE });
  assert.equal(r.ok, true);
  assert.deepEqual(r.changes, [
    { key: 'sharing.schedules', on: false, reason: 'repair', cause: 'sharing.grants' },
    { key: 'audit.export', on: false, reason: 'repair', cause: 'audit.log' },
  ]);
  assert.equal(r.needsConfirmation, true);
  assert.deepEqual(unmetRequires(new Map(Object.entries(r.next)), FEATURES), []);
  // Turning the requirement on is not a repair: it fixes it the other way.
  const fixed = planToggle({ current: broken, key: 'audit.log', on: true, ceiling: NONE });
  assert.deepEqual(fixed.changes.map((c) => [c.key, c.reason]), [['sharing.schedules', 'repair']]);
  assert.equal(fixed.next['audit.export'], true);
});

test('ceilingFor: kill switches, platform-only and the parent\'s ceiling, for the planner', () => {
  const parent = computeEntitlements({ org: { id: 'p', kind: 'integrator', planKey: 'integrator' }, now: NOW,
    overrides: [{ featureKey: 'audit.log', enabled: false }] });
  const c = ceilingFor({ orgKind: 'business', switchedOff: ['live.ptz'], parent });
  assert.equal(c.get('live.ptz'), 'killswitch');
  assert.equal(c.get('ai.lab'), 'platformOnly');
  assert.equal(c.get('audit.log'), 'parent');
  assert.equal(c.get('audit.export'), 'parent', 'off in the parent because it needs audit.log');
  assert.equal(c.get('security.sso'), 'parent', 'off for the integrator, so off for its customers');
  assert.equal(c.has('live.view'), false);
  const platform = ceilingFor({ orgKind: 'platform' });
  assert.equal(platform.has('ai.lab'), false);
  const r = planToggle({ current: freePlan, key: 'audit.export', on: true, ceiling: c });
  assert.equal(r.code, 'FEATURE_BLOCKED');
});

test('entitlements: a feature whose requirement is off for any reason resolves off', () => {
  const org = { id: 'o', kind: 'business', planKey: 'business' };
  const custom = new Map([...PLANS.business.features].map(([k, v]) => [k, v]));
  const cases = [
    ['plan', { planFeatures: new Map([...custom, ['audit.log', { enabled: false, limit: null }],
      ['audit.export', { enabled: true, limit: null }]]) }, 'requires'],
    ['override', { overrides: [{ featureKey: 'recordings.export', enabled: false }] }, 'requires'],
    ['kill switch', { switchedOff: ['live.views'] }, 'requires'],
  ];
  const key = { plan: 'audit.export', override: 'recordings.evidence', 'kill switch': 'live.customLayouts' };
  for (const [name, input, source] of cases) {
    const e = computeEntitlements({ org, now: NOW, ...input }).get(key[name]);
    assert.deepEqual({ enabled: e.enabled, source: e.source }, { enabled: false, source }, name);
  }
  const parent = computeEntitlements({ org: { id: 'p', kind: 'integrator', planKey: 'integrator' }, now: NOW,
    overrides: [{ featureKey: 'audit.log', enabled: false }] });
  const child = computeEntitlements({ org: { ...org, parentOrgId: 'p', planKey: 'enterprise' }, now: NOW, parent,
    overrides: [{ featureKey: 'audit.export', enabled: true }] });
  assert.equal(child.get('audit.export').enabled, false, 'parent ceiling on what it needs');
});
