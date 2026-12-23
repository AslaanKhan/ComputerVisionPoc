// The UI ↔ server contract audit (2026-12-22), PLAT items, on the real schema with the tenancy world:
//   1. GET /api/platform/orgs/:id/members: the org's people for "View as…", staff left out, in scope only;
//   2. staffName and targetName in both support-session lists;
//   4. a plan limit can be set back to Off;
//   6. staff edits keep includeChildren per org and refuse an empty list for a list-scoped member;
//   8. CONFIRMATION_REQUIRED lists the repairs (reason 'repair') with the cascade.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './helpers/test-db.js';
import { buildTenancy, DAY } from './fixtures/tenancy.js';
import { createOrgsService } from '../src/platform/orgs.js';
import { createSupportSessions } from '../src/platform/support-sessions.js';
import { createOrgSupport } from '../src/platform/org-support.js';
import { createFeaturesService } from '../src/platform/features.js';
import { createStaffService } from '../src/platform/staff.js';
import { readSnapshot } from '../src/policy/snapshot.js';

const NOW = DAY + 30 * 60e3;
let t; let world;
const audit = { write: () => {} };

before(async () => {
  t = await openTestDb();
  world = await buildTenancy(t);
});
after(async () => { await t?.close(); });

const actor = async (name, extra = {}) => ({ principal: await world.principal(name, { at: NOW, ...extra }),
  ctx: { now: NOW, ip: '203.0.113.7', requestId: 'r-contract', totpForPasskey: true } });
/** A member acting in their own org (the tenancy actor: with the org's policy snapshot). */
const orgActor = async (name, orgKey) => {
  const base = await actor(name);
  const { snapshot } = await t.systemFor('src/policy/snapshot.js').system('policy-load',
    (q) => readSnapshot(q, { orgId: world.ids.orgs[orgKey], userId: base.principal.userId, now: NOW }));
  return { ...base, snapshot };
};
const code = async (promise) => promise.then(() => 'OK', (err) => err.code ?? err.message);
const sys = (file) => t.systemFor(`src/platform/${file}`);

test('1: the org\'s members for "View as…": people only (no staff), in the staff member\'s scope', async () => {
  const orgs = createOrgsService({ orgKeys: { createForOrg: async () => {} }, sys: sys('orgs.js'), publicUrl: 'https://nvr.example.test', audit });
  const page = await orgs.members(await actor('support'), world.ids.orgs.acme);
  const emails = page.items.map((m) => m.email).sort();
  assert.deepEqual(emails, ['acme-admin@x.test', 'acme-contractor@x.test', 'acme-guard@x.test', 'acme-operator@x.test',
    'acme-owner@x.test', 'acme-viewer@x.test']);
  const owner = page.items.find((m) => m.email === 'acme-owner@x.test');
  assert.deepEqual(Object.keys(owner).sort(), ['email', 'name', 'roleKey', 'roleName', 'status', 'userId']);
  assert.equal(owner.userId, world.ids.users['acme-owner']);
  assert.equal(owner.roleKey, 'owner');
  // The platform org's own people are staff: nobody to view as.
  const platform = await orgs.members(await actor('super'), world.ids.orgs.platform);
  assert.deepEqual(platform.items, []);
  assert.equal(await code(orgs.members(await actor('support'), world.ids.orgs.beta)), 'NOT_FOUND', 'out of scope');
  assert.equal(await code(orgs.members(await actor('acme-owner'), world.ids.orgs.acme)), 'PERMISSION_DENIED', 'not staff');
  const searched = await orgs.members(await actor('support'), world.ids.orgs.acme, { q: 'OPERATOR' });
  assert.deepEqual(searched.items.map((m) => m.email), ['acme-operator@x.test']);
  const one = await orgs.members(await actor('support'), world.ids.orgs.acme, { limit: 2 });
  assert.equal(one.items.length, 2);
  assert.equal(one.truncated, true);
});

test('2: both support-session lists name the staff member and the person viewed as', async () => {
  const sessions = createSupportSessions({ sys: sys('support-sessions.js'), audit });
  const platformSide = await sessions.list(await actor('super'), { orgId: world.ids.orgs.acme });
  assert.ok(platformSide.items.length > 0, 'the fixture has support sessions in Acme');
  for (const s of platformSide.items) {
    assert.equal(typeof s.staffName, 'string', 'staffName');
    assert.equal(s.targetName === null || typeof s.targetName === 'string', true);
    if (s.targetUserId) assert.equal(typeof s.targetName, 'string', 'targetName for a view-as session');
  }
  const orgSide = createOrgSupport({ db: t.db, audit, sys: sys('org-support.js') });
  const own = await orgSide.list(await orgActor('acme-owner', 'acme'));
  assert.ok(own.items.length > 0);
  for (const s of own.items) {
    assert.equal(typeof s.staffName, 'string', 'the org sees who entered');
    if (s.targetUserId) assert.equal(typeof s.targetName, 'string');
  }
});

test('4: a plan limit can be set back to Off, and a number turns it on again', async () => {
  const features = createFeaturesService({ sys: sys('features.js'), audit });
  const superA = await actor('super');
  // limit_value is a bigint: real Postgres gives it as text, PGlite as a number; read it as an int on both.
  const read = async () => (await t.admin.query(`select enabled, limit_value::int as limit_value from app.plan_features
    where plan_key = 'pro' and feature_key = 'limit.recorders'`)).rows[0];
  await features.setPlanLimit(superA, { planKey: 'pro', featureKey: 'limit.recorders', limit: 5 });
  assert.deepEqual(await read(), { enabled: true, limit_value: 5 });
  const off = await features.setPlanSwitch(superA, { planKey: 'pro', featureKey: 'limit.recorders', on: false });
  assert.equal(off.on, false);
  assert.deepEqual(await read(), { enabled: false, limit_value: null });
  assert.equal(await code(features.setPlanSwitch(superA, { planKey: 'pro', featureKey: 'limit.recorders', on: true })), 'VALIDATION',
    'turning a limit on needs its number');
  await features.setPlanLimit(superA, { planKey: 'pro', featureKey: 'limit.recorders', limit: 7 });
  assert.deepEqual(await read(), { enabled: true, limit_value: 7 });
});

test('6: staff edits keep includeChildren per org, and an empty list for a list-scoped member is refused', async () => {
  const staff = createStaffService({ sys: sys('staff.js'), audit, passkeysAvailable: false });
  const superA = await actor('super');
  const padmin = world.ids.users.padmin;
  // Staff must have a second factor before their record changes.
  await t.admin.query(`insert into app.totp_credentials (user_id, secret_ciphertext, confirmed_at) values ($1, '\\x00', now())`, [padmin]);
  const updated = await staff.update(superA, padmin, { orgs: [{ orgId: world.ids.orgs.secureco, includeChildren: false },
    { orgId: world.ids.orgs.solo, includeChildren: true }] });
  const byOrg = Object.fromEntries(updated.orgs.map((o) => [o.orgId, o.includeChildren]));
  assert.deepEqual(byOrg, { [world.ids.orgs.secureco]: false, [world.ids.orgs.solo]: true });
  assert.equal(await code(staff.update(superA, padmin, { orgs: [] })), 'VALIDATION', 'an empty list is almost surely a UI bug');
  await staff.update(superA, padmin, { orgs: [{ orgId: world.ids.orgs.secureco, includeChildren: true }] });
});

test('8: CONFIRMATION_REQUIRED lists the repairs with the cascade, so the UI can show them first', async () => {
  const features = createFeaturesService({ sys: sys('features.js'), audit });
  const superA = await actor('super');
  // A switch saved on without what it needs (as before a requires link existed): any change repairs it.
  const { FEATURES, FEATURE_KEYS } = await import('../src/features/catalogue.js');
  const needy = FEATURE_KEYS.find((k) => FEATURES[k].kind === 'switch' && FEATURES[k].requires.length > 0);
  const need = FEATURES[needy].requires[0];
  const other = FEATURE_KEYS.find((k) => FEATURES[k].kind === 'switch' && k !== needy && k !== need
    && !FEATURES[k].requires.length && !FEATURE_KEYS.some((d) => FEATURES[d].requires.includes(k)) && !FEATURES[k].platformOnly);
  await t.admin.query(`insert into app.plan_features (plan_key, feature_key, enabled) values ('free', $1, true), ('free', $2, false)
    on conflict (plan_key, feature_key) do update set enabled = excluded.enabled`, [needy, need]);
  const err = await features.setPlanSwitch(superA, { planKey: 'free', featureKey: other, on: false }).then(() => null, (e) => e);
  assert.equal(err?.code, 'CONFIRMATION_REQUIRED', `${other} off repairs ${needy} (needs ${need})`);
  assert.deepEqual(err.details.changes.filter((c) => c.reason === 'repair').map((c) => [c.key, c.on, c.cause]), [[needy, false, need]]);
});
