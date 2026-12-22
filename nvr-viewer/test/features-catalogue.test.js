import test from 'node:test';
import assert from 'node:assert/strict';
import { FEATURES, FEATURE_KEYS, LIMIT_UNITS, getFeature } from '../src/features/catalogue.js';
import { PLANS, PLAN_KEYS, getPlan } from '../src/features/plans.js';
import { PERMISSIONS } from '../src/policy/permissions.js';

const KEY_RE = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)*$/;
const PLAN_KEY_RE = /^[a-z][a-z0-9-]{1,30}$/;

test('catalogue: keys are unique, well formed, and entries are frozen', () => {
  assert.equal(new Set(FEATURE_KEYS).size, FEATURE_KEYS.length);
  for (const key of FEATURE_KEYS) {
    const f = FEATURES[key];
    assert.match(key, KEY_RE);
    assert.equal(f.key, key);
    assert.ok(['switch', 'limit'].includes(f.kind), key);
    assert.ok(f.category.length > 0 && f.name.length > 0, key);
    assert.equal(typeof f.platformOnly, 'boolean', key);
    assert.ok(Object.isFrozen(f) && Object.isFrozen(f.requires), key);
  }
  assert.ok(Object.isFrozen(FEATURES));
});

test('catalogue: limits have units; switches have none', () => {
  for (const f of Object.values(FEATURES)) {
    if (f.kind === 'limit') assert.ok(LIMIT_UNITS.includes(f.unit), `${f.key} unit ${f.unit}`);
    else assert.equal(f.unit, null, f.key);
  }
  assert.equal(FEATURES['limit.storageGb'].unit, 'gb');
  assert.equal(FEATURES['limit.exportMinutesMonth'].unit, 'minutes');
  assert.equal(FEATURES['audit.retentionDays'].unit, 'days');
});

test('catalogue: `requires` keys exist and there are no cycles', () => {
  for (const f of Object.values(FEATURES)) {
    for (const r of f.requires) assert.ok(FEATURES[r], `${f.key} requires unknown ${r}`);
  }
  const state = new Map();
  const visit = (key, trail) => {
    if (state.get(key) === 'done') return;
    assert.notEqual(state.get(key), 'open', `cycle: ${[...trail, key].join(' -> ')}`);
    state.set(key, 'open');
    for (const r of FEATURES[key].requires) visit(r, [...trail, key]);
    state.set(key, 'done');
  };
  for (const key of FEATURE_KEYS) visit(key, []);
  const links = {
    'settings.writeCpplus': ['settings.write'],
    'audit.export': ['audit.log'],
    'sharing.schedules': ['sharing.grants'],
    'sharing.crossOrg': ['sharing.grants'],
    'recordings.evidence': ['recordings.export'],
    'live.customLayouts': ['live.views'],
  };
  for (const [key, requires] of Object.entries(links)) assert.deepEqual(FEATURES[key].requires, requires, key);
  const withRequires = FEATURE_KEYS.filter((k) => FEATURES[k].requires.length > 0).sort();
  assert.deepEqual(withRequires, Object.keys(links).sort(), 'no other requires links');
});

test('catalogue: every permission feature is a catalogue key (or null)', () => {
  for (const p of Object.values(PERMISSIONS)) {
    assert.ok(p.feature === null || FEATURES[p.feature], `${p.key} needs unknown feature ${p.feature}`);
  }
});

test('catalogue: platform-only features are the internal tools and the AI lab', () => {
  const only = FEATURE_KEYS.filter((k) => FEATURES[k].platformOnly).sort();
  assert.deepEqual(only, ['ai.lab', 'tools.diagnostics', 'tools.rpcConsole']);
  assert.equal(getFeature('live.view').kind, 'switch');
  assert.equal(getFeature('nope'), null);
  assert.equal(getFeature('hasOwnProperty'), null);
});

test('plans: the six built-in presets, each with every catalogue key', () => {
  assert.deepEqual([...PLAN_KEYS], ['free', 'pro', 'business', 'integrator', 'enterprise', 'internal']);
  for (const key of PLAN_KEYS) {
    const plan = PLANS[key];
    assert.match(key, PLAN_KEY_RE);
    assert.equal(plan.key, key);
    assert.equal(plan.isBuiltin, true);
    assert.deepEqual([...plan.features.keys()].sort(), [...FEATURE_KEYS].sort(), key);
    for (const [fk, v] of plan.features) {
      assert.equal(typeof v.enabled, 'boolean', `${key}/${fk}`);
      if (FEATURES[fk].kind === 'switch') assert.equal(v.limit, null, `${key}/${fk}`);
      else assert.ok(v.limit === null || (Number.isInteger(v.limit) && v.limit >= 0), `${key}/${fk}`);
      assert.ok(Object.isFrozen(v));
    }
    assert.throws(() => plan.features.set('live.view', { enabled: false }), /read-only/);
  }
});

test('plans: platform-only keys are on only in the internal plan', () => {
  for (const fk of FEATURE_KEYS.filter((k) => FEATURES[k].platformOnly)) {
    for (const pk of PLAN_KEYS) {
      assert.equal(PLANS[pk].features.get(fk).enabled, pk === 'internal', `${pk}/${fk}`);
    }
  }
});

test('plans: a plan never turns a feature on without what it requires', () => {
  for (const pk of PLAN_KEYS) {
    for (const [fk, v] of PLANS[pk].features) {
      if (!v.enabled) continue;
      for (const r of FEATURES[fk].requires) assert.ok(PLANS[pk].features.get(r).enabled, `${pk}: ${fk} needs ${r}`);
    }
  }
});

test('plans: spot checks against the §6.2 tables', () => {
  const cell = (pk, fk) => PLANS[pk].features.get(fk);
  const cases = [
    ['free', 'live.hd', false, null], ['pro', 'live.hd', true, null],
    ['pro', 'settings.write', false, null], ['business', 'settings.write', true, null],
    ['enterprise', 'settings.writeCpplus', false, null], ['internal', 'settings.writeCpplus', true, null],
    ['enterprise', 'support.approvalRequired', true, null], ['internal', 'support.approvalRequired', false, null],
    ['integrator', 'integrator.customers', true, null], ['enterprise', 'integrator.customers', false, null],
    ['internal', 'integrator.customers', true, null], ['internal', 'limit.customerOrgs', true, null],
    ['internal', 'support.approvalRequired', false, null],
    ['free', 'limit.recorders', true, 1], ['enterprise', 'limit.recorders', true, null],
    ['free', 'limit.guestLinks', true, 0], ['enterprise', 'limit.concurrentStreams', true, 256],
    ['internal', 'limit.concurrentStreams', true, null], ['integrator', 'limit.customerOrgs', true, 50],
    ['internal', 'audit.retentionDays', true, 730],
  ];
  for (const [pk, fk, enabled, limit] of cases) assert.deepEqual({ ...cell(pk, fk) }, { enabled, limit }, `${pk}/${fk}`);
  assert.equal(getPlan('pro').name, 'Pro');
  assert.equal(getPlan('gold'), null);
  assert.equal(getPlan('__proto__'), null);
});
