// T4.3: the platform features service on the real schema, with the tenancy world's staff.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './helpers/test-db.js';
import { buildTenancy } from './fixtures/tenancy.js';
import { createFeaturesService } from '../src/platform/features.js';

let t;
let world;
let service;
const audit = [];
const NOW = Date.now();

before(async () => {
  t = await openTestDb();
  world = await buildTenancy(t);
  service = createFeaturesService({ sys: t.systemFor('src/platform/features.js'),
    audit: { write: (entry) => { audit.push(entry); } } });
});
after(async () => { await t?.close(); });

const actor = async (name, extra = {}) => ({ principal: await world.principal(name, { at: NOW, auth: extra.auth }),
  ctx: { now: NOW, ip: '203.0.113.7', requestId: 'r-1', ...extra.ctx } });
const code = async (promise) => promise.then(() => 'OK', (err) => err.code ?? err.message);
const one = async (sql, params) => (await t.admin.query(sql, params)).rows[0];
const platformVersion = async () => Number((await one('select version from app.platform_state')).version);
const planValue = async (plan, key) => (await one(
  'select enabled from app.plan_features where plan_key = $1 and feature_key = $2', [plan, key]))?.enabled;

test('catalogue: staff who may read orgs see features, plans and kill switches; others are refused', async () => {
  const c = await service.catalogue(await actor('support'));
  assert.ok(c.features.some((f) => f.key === 'audit.export' && f.requires.includes('audit.log')));
  assert.equal(c.plans.find((p) => p.key === 'business').values['live.view'].enabled, true);
  assert.deepEqual(c.killSwitches.map((s) => [s.featureKey, s.enabled]), [['tools.reconnect', false]]);
  assert.equal(await code(service.catalogue(await actor('acme-owner'))), 'PERMISSION_DENIED');
});

test('plan switches cascade, ask for confirmation first, and bump platform_state', async () => {
  const sup = await actor('super');
  const before = await platformVersion();
  const ask = { planKey: 'pro', featureKey: 'audit.export', on: true };
  const refused = await service.setPlanSwitch(sup, ask).catch((e) => e);
  assert.equal(refused.code, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(refused.details.changes.map((c) => [c.key, c.on, c.reason]), [['audit.log', true, 'required']]);
  assert.equal(await planValue('pro', 'audit.log'), false, 'nothing written before the confirmation');
  const done = await service.setPlanSwitch(sup, { ...ask, confirm: true });
  assert.deepEqual(done.changes.map((c) => c.key), ['audit.log']);
  assert.deepEqual([await planValue('pro', 'audit.export'), await planValue('pro', 'audit.log')], [true, true]);
  assert.ok(await platformVersion() > before);
  const off = await service.setPlanSwitch(sup, { planKey: 'pro', featureKey: 'audit.log', on: false, confirm: true });
  assert.deepEqual(off.changes.map((c) => [c.key, c.reason]), [['audit.export', 'dependent']]);
  assert.equal(await planValue('pro', 'audit.export'), false);
  assert.ok(audit.some((e) => e.action === 'platform.plan.feature' && e.platformVisible && e.actorKind === 'staff'));
});

test('plan edits: refusals', async () => {
  const sup = await actor('super');
  assert.equal(await code(service.setPlanSwitch(sup, { planKey: 'business', featureKey: 'ai.lab', on: true })),
    'FEATURE_BLOCKED', 'platform-only');
  assert.equal(await code(service.setPlanSwitch(sup, { planKey: 'internal', featureKey: 'ai.lab', on: true })), 'OK');
  assert.equal(await code(service.setPlanSwitch(sup, { planKey: 'nope', featureKey: 'live.hd', on: true })), 'NOT_FOUND');
  assert.equal(await code(service.setPlanSwitch(sup, { planKey: 'pro', featureKey: 'limit.recorders', on: true })),
    'VALIDATION');
  assert.equal(await code(service.setPlanSwitch(await actor('support'), { planKey: 'pro', featureKey: 'live.hd', on: true })),
    'PERMISSION_DENIED');
  assert.equal(await code(service.setPlanSwitch(await actor('super', { auth: 'stale' }),
    { planKey: 'pro', featureKey: 'live.hd', on: true })), 'STEP_UP_REQUIRED');
  await service.setPlanLimit(sup, { planKey: 'pro', featureKey: 'limit.recorders', limit: 6 });
  assert.equal(Number((await one(`select limit_value from app.plan_features where plan_key = 'pro'
    and feature_key = 'limit.recorders'`)).limit_value), 6);
  assert.equal(await code(service.setPlanLimit(sup, { planKey: 'pro', featureKey: 'live.hd', limit: 1 })), 'VALIDATION');
});

test('plan edits need staff who cover every org: a list-scoped Platform Admin is refused', async () => {
  const padmin = await actor('padmin');
  const before = await planValue('pro', 'live.hd');
  assert.equal(await code(service.setPlanSwitch(padmin, { planKey: 'pro', featureKey: 'live.hd', on: !before })),
    'PERMISSION_DENIED');
  assert.equal(await code(service.setPlanSwitch(padmin, { planKey: 'pro', featureKey: 'limit.recorders', on: false })),
    'PERMISSION_DENIED');
  assert.equal(await code(service.setPlanLimit(padmin, { planKey: 'pro', featureKey: 'limit.recorders', limit: 99 })),
    'PERMISSION_DENIED');
  assert.equal(await planValue('pro', 'live.hd'), before, 'nothing written');
});

test('org overrides: the cascade under the org ceiling, scope, reason and expiry; the org version bumps', async () => {
  const padmin = await actor('padmin');
  const acme = world.ids.orgs.acme;
  const version = async () => Number((await one('select policy_version from app.orgs where id = $1', [acme])).policy_version);
  const v0 = await version();
  const base = { orgId: acme, featureKey: 'sharing.grants', on: false, reason: 'customer asked' };
  assert.equal(await code(service.setOrgOverride(padmin, base)), 'CONFIRMATION_REQUIRED');
  const r = await service.setOrgOverride(padmin, { ...base, confirm: true,
    expiresAt: new Date(NOW + 86400e3).toISOString() });
  assert.deepEqual(r.writes.map((w) => [w.key, w.on]),
    [['sharing.grants', false], ['sharing.schedules', false], ['sharing.crossOrg', false]]);
  assert.ok(await version() > v0);
  const table = await service.orgEntitlements(padmin, acme);
  const row = table.find((x) => x.key === 'sharing.grants');
  assert.deepEqual([row.plan.enabled, row.override.enabled, row.effective.enabled, row.effective.source],
    [true, false, false, 'override']);
  assert.equal(row.override.reason, 'customer asked');
  await service.clearOrgOverride(padmin, { orgId: acme, featureKey: 'sharing.schedules' });
  assert.equal(await code(service.clearOrgOverride(padmin, { orgId: acme, featureKey: 'sharing.schedules' })), 'NOT_FOUND');

  const cases = [
    ['above the parent ceiling', { orgId: acme, featureKey: 'live.talk', on: true, reason: 'try' }, 'FEATURE_BLOCKED'],
    ['an expiry in the past', { ...base, expiresAt: new Date(NOW - 1000).toISOString() }, 'VALIDATION'],
    ['a reason too short', { ...base, reason: 'no' }, 'VALIDATION'],
    ['a limit given for a switch', { ...base, limit: 3 }, 'VALIDATION'],
    ['an org outside the staff scope', { ...base, orgId: world.ids.orgs.moreyeahs }, 'NOT_FOUND'],
    ['an org that does not exist', { ...base, orgId: '00000000-0000-7000-8000-000000000000' }, 'NOT_FOUND'],
    ['a malformed org id', { ...base, orgId: 'acme' }, 'NOT_FOUND'],
  ];
  for (const [name, input, want] of cases) assert.equal(await code(service.setOrgOverride(padmin, input)), want, name);
  const lim = await service.setOrgOverride(padmin, { orgId: acme, featureKey: 'limit.recorders', limit: 40, reason: 'trial' });
  assert.deepEqual(lim.writes, [{ key: 'limit.recorders', on: true, limit: 40 }]);
  assert.equal(await code(service.setOrgOverride(await actor('support'), base)), 'PERMISSION_DENIED');
  assert.equal(await code(service.orgEntitlements(await actor('support'), world.ids.orgs.beta)), 'NOT_FOUND');
});

test('kill switches: passkey step-up (TOTP behind the flag), Super Admin only, platform_state bumps', async () => {
  const input = { featureKey: 'live.replay', enabled: false, reason: 'incident 42' };
  assert.equal(await code(service.setKillSwitch(await actor('super'), input)), 'STEP_UP_REQUIRED');
  assert.equal(await code(service.setKillSwitch(await actor('padmin', { ctx: { totpForPasskey: true } }), input)),
    'PERMISSION_DENIED');
  const before = await platformVersion();
  await service.setKillSwitch(await actor('super', { ctx: { totpForPasskey: true } }), input);
  assert.equal((await one(`select enabled from app.platform_switches where feature_key = 'live.replay'`)).enabled, false);
  assert.ok(await platformVersion() > before);
  assert.ok(audit.some((e) => e.action === 'platform.kill_switch' && e.orgId === null));
});
