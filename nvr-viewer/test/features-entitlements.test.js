import test from 'node:test';
import assert from 'node:assert/strict';
import { computeEntitlements, featureDenyCode } from '../src/features/entitlements.js';
import { FEATURE_KEYS } from '../src/features/catalogue.js';

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const HOUR = 3600e3;

const businessOrg = { id: 'o-biz', kind: 'business', planKey: 'business' };
const internalOrg = { id: 'o-plat', kind: 'platform', planKey: 'internal' };
const integrator = { id: 'o-int', kind: 'integrator', planKey: 'integrator' };
const child = { id: 'o-child', kind: 'business', planKey: 'enterprise', parentOrgId: 'o-int' };

const ent = (input) => computeEntitlements({ now: NOW, ...input });
const pick = (map, key) => ({ ...map.get(key) });

test('entitlements: every catalogue key is present, frozen, and the map is read-only', () => {
  const e = ent({ org: businessOrg });
  assert.deepEqual([...e.keys()].sort(), [...FEATURE_KEYS].sort());
  assert.ok(Object.isFrozen(e.get('live.view')));
  assert.throws(() => e.set('live.view', { enabled: true }), /read-only/);
});

test('entitlements: the layers, table-driven', () => {
  const parentEnt = ent({ org: integrator });
  const cases = [
    { name: 'plan on', input: { org: businessOrg }, key: 'live.hd',
      want: { enabled: true, limit: null, source: 'plan' } },
    { name: 'plan off', input: { org: businessOrg }, key: 'settings.writeCpplus',
      want: { enabled: false, limit: null, source: 'plan' } },
    { name: 'plan limit', input: { org: businessOrg }, key: 'limit.recorders',
      want: { enabled: true, limit: 25, source: 'plan' } },
    { name: 'unlimited limit', input: { org: internalOrg }, key: 'limit.recorders',
      want: { enabled: true, limit: null, source: 'plan' } },
    { name: 'kill switch beats the plan', input: { org: businessOrg, switchedOff: ['live.hd'] }, key: 'live.hd',
      want: { enabled: false, limit: null, source: 'killswitch' } },
    { name: 'kill switch on a limit leaves nothing', input: { org: internalOrg, switchedOff: ['limit.views'] },
      key: 'limit.views', want: { enabled: false, limit: 0, source: 'killswitch' } },
    { name: 'override turns a feature on', key: 'live.tours',
      input: { org: { ...businessOrg, planKey: 'free' }, overrides: [{ featureKey: 'live.tours', enabled: true }] },
      want: { enabled: true, limit: null, source: 'override' } },
    { name: 'override turns a feature off', key: 'live.hd',
      input: { org: businessOrg, overrides: [{ featureKey: 'live.hd', enabled: false }] },
      want: { enabled: false, limit: null, source: 'override' } },
    { name: 'override raises a limit', key: 'limit.recorders',
      input: { org: businessOrg, overrides: [{ featureKey: 'limit.recorders', enabled: true, limitValue: 40 }] },
      want: { enabled: true, limit: 40, source: 'override' } },
    { name: 'override with an unlimited limit', key: 'limit.recorders',
      input: { org: businessOrg, overrides: [{ featureKey: 'limit.recorders', enabled: true, limitValue: null }] },
      want: { enabled: true, limit: null, source: 'override' } },
    { name: 'override without a limit value keeps the plan limit', key: 'limit.recorders',
      input: { org: businessOrg, overrides: [{ featureKey: 'limit.recorders', enabled: true }] },
      want: { enabled: true, limit: 25, source: 'override' } },
    { name: 'override in the future still applies', key: 'live.tours',
      input: { org: { ...businessOrg, planKey: 'free' },
        overrides: [{ featureKey: 'live.tours', enabled: true, expiresAt: NOW + HOUR }] },
      want: { enabled: true, limit: null, source: 'override' } },
    { name: 'expired override lapses to the plan (number)', key: 'live.tours',
      input: { org: { ...businessOrg, planKey: 'free' },
        overrides: [{ featureKey: 'live.tours', enabled: true, expiresAt: NOW }] },
      want: { enabled: false, limit: null, source: 'plan' } },
    { name: 'expired override lapses to the plan (ISO string)', key: 'live.tours',
      input: { org: { ...businessOrg, planKey: 'free' },
        overrides: [{ featureKey: 'live.tours', enabled: true, expiresAt: new Date(NOW - 1).toISOString() }] },
      want: { enabled: false, limit: null, source: 'plan' } },
    { name: 'expired override lapses to the plan (Date)', key: 'live.tours',
      input: { org: { ...businessOrg, planKey: 'free' },
        overrides: [{ featureKey: 'live.tours', enabled: true, expiresAt: new Date(NOW - HOUR) }] },
      want: { enabled: false, limit: null, source: 'plan' } },
    { name: 'an unreadable expiry counts as expired', key: 'live.tours',
      input: { org: { ...businessOrg, planKey: 'free' },
        overrides: [{ featureKey: 'live.tours', enabled: true, expiresAt: 'soon' }] },
      want: { enabled: false, limit: null, source: 'plan' } },
    { name: 'kill switch beats an override', key: 'live.tours',
      input: { org: businessOrg, switchedOff: ['live.tours'], overrides: [{ featureKey: 'live.tours', enabled: true }] },
      want: { enabled: false, limit: null, source: 'killswitch' } },
    { name: 'platform-only stays off for a customer, even overridden', key: 'ai.lab',
      input: { org: businessOrg, overrides: [{ featureKey: 'ai.lab', enabled: true }] },
      want: { enabled: false, limit: null, source: 'platformOnly' } },
    { name: 'platform-only is on in the platform org', input: { org: internalOrg }, key: 'ai.lab',
      want: { enabled: true, limit: null, source: 'plan' } },
    { name: 'platform-only for a customer on the internal plan', key: 'tools.rpcConsole',
      input: { org: { ...businessOrg, planKey: 'internal' } },
      want: { enabled: false, limit: null, source: 'platformOnly' } },
    { name: 'requires: CP Plus writes need settings.write', key: 'settings.writeCpplus',
      input: { org: internalOrg, overrides: [{ featureKey: 'settings.write', enabled: false }] },
      want: { enabled: false, limit: null, source: 'requires', requires: 'settings.write' } },
    { name: 'requires follows a kill switch on the needed feature', key: 'settings.writeCpplus',
      input: { org: internalOrg, switchedOff: ['settings.write'] },
      want: { enabled: false, limit: null, source: 'requires', requires: 'settings.write' } },
    { name: 'child above its parent: the ceiling wins', key: 'security.sso',
      input: { org: child, parent: parentEnt },
      want: { enabled: false, limit: null, source: 'parent' } },
    { name: 'child override above its parent: the ceiling still wins', key: 'support.approvalRequired',
      input: { org: child, parent: parentEnt, overrides: [{ featureKey: 'support.approvalRequired', enabled: true }] },
      want: { enabled: false, limit: null, source: 'parent' } },
    { name: 'child within its parent keeps its own limit', key: 'limit.recorders',
      input: { org: child, parent: parentEnt },
      want: { enabled: true, limit: null, source: 'plan' } },
    { name: 'unknown plan: everything off', key: 'live.view',
      input: { org: { ...businessOrg, planKey: 'gold' } },
      want: { enabled: false, limit: null, source: 'plan' } },
    { name: 'unknown plan: limits are zero', key: 'limit.recorders',
      input: { org: { ...businessOrg, planKey: 'gold' } },
      want: { enabled: false, limit: 0, source: 'plan' } },
    { name: 'custom plan features are used when given', key: 'live.tours',
      input: { org: { ...businessOrg, planKey: 'custom-1' },
        planFeatures: new Map([['live.tours', { enabled: true, limit: null }]]) },
      want: { enabled: true, limit: null, source: 'plan' } },
  ];
  for (const c of cases) assert.deepEqual(pick(ent(c.input), c.key), c.want, c.name);
});

test('entitlements: a parent kill switch reaches the child through the ceiling', () => {
  const parentEnt = ent({ org: integrator, switchedOff: ['live.ptz'] });
  const e = ent({ org: child, parent: parentEnt, switchedOff: [] });
  assert.equal(e.get('live.ptz').source, 'parent');
});

test('entitlements: unknown override keys are ignored, not granted', () => {
  const e = ent({ org: businessOrg, overrides: [{ featureKey: 'live.teleport', enabled: true }] });
  assert.equal(e.has('live.teleport'), false);
});

test('entitlements: bad input fails loudly', () => {
  assert.throws(() => computeEntitlements({ org: businessOrg }), /now/);
  assert.throws(() => computeEntitlements({ org: businessOrg, now: Number.NaN }), /now/);
  assert.throws(() => computeEntitlements({ now: NOW }), /org/);
  assert.throws(() => ent({ org: child }), /parent/);
});

test('featureDenyCode maps the source to the deny code', () => {
  const cases = [
    ['killswitch', 'FEATURE_DISABLED_PLATFORM'], ['parent', 'PARENT_CEILING'], ['plan', 'NOT_IN_PLAN'],
    ['override', 'NOT_IN_PLAN'], ['platformOnly', 'NOT_IN_PLAN'], ['requires', 'NOT_IN_PLAN'],
  ];
  for (const [source, code] of cases) assert.equal(featureDenyCode({ enabled: false, source }), code, source);
  assert.equal(featureDenyCode(undefined), 'NOT_IN_PLAN');
  assert.equal(featureDenyCode({ enabled: true, source: 'plan' }), null);
});
