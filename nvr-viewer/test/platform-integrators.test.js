// T7.1: integrators: customer orgs, reseller overrides, and entering a customer org (policy included).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openTestDb } from './helpers/test-db.js';
import { buildTenancy, DAY, IPS } from './fixtures/tenancy.js';
import { createIntegratorService } from '../src/platform/integrators.js';
import { readSupport } from '../src/platform/support-sessions.js';
import { readSnapshot } from '../src/policy/snapshot.js';
import { snapshotUserOf } from '../src/policy/rights.js';
import { can } from '../src/policy/can.js';

const HOUR = 3600e3;
const NOW = DAY + 2 * HOUR;
let t;
let world;
let service;
const audit = [];
const auth = {};

before(async () => {
  t = await openTestDb();
  world = await buildTenancy(t);
  service = createIntegratorService({ orgKeys: { createForOrg: async () => {} }, sys: t.systemFor('src/platform/integrators.js'), publicUrl: 'https://nvr.example.test',
    audit: { write: (e) => { audit.push(e); } } });
  for (const name of ['sec-owner', 'super', 'my-owner']) {
    auth[name] = (await t.admin.query(`insert into app.sessions (token_hash, kind, user_id, auth_at, security_version,
      idle_expires_at, absolute_expires_at) values ($1, 'user', $2, $3, 1, $4, $4) returning id`,
    [randomBytes(32), world.ids.users[name], new Date(NOW - 60e3), new Date(NOW + 12 * HOUR)])).rows[0].id;
  }
});
after(async () => { await t?.close(); });

const sys = () => t.systemFor('src/policy/snapshot.js');
const snap = (orgKey, user) => sys().system('policy-load', (q) => readSnapshot(q,
  { orgId: world.ids.orgs[orgKey], userId: world.ids.users[user] ?? user, now: NOW })).then((r) => r.snapshot);
async function actor(user, orgKey, { stale = false } = {}) {
  return { principal: { kind: 'user', userId: world.ids.users[user], sessionId: auth[user],
    authAt: stale ? NOW - HOUR : NOW - 60e3, amr: ['pwd', 'otp'] }, snapshot: await snap(orgKey, user), ctx: { now: NOW, ip: IPS.office } };
}
const code = async (promise) => promise.then(() => 'OK', (err) => err.code ?? err.message);
const id = (k) => world.ids.orgs[k];

test('customer orgs: list with usage, create under the integrator (limit), top-level from the platform org', async () => {
  const sec = await actor('sec-owner', 'secureco');
  const kids = await service.listChildren(sec);
  assert.deepEqual(kids.map((k) => k.org.slug), ['acme', 'beta']);
  assert.deepEqual(kids[0].usage, { recorders: 2, cameras: 6, members: 6 });
  assert.notEqual(await code(service.listChildren(await actor('my-owner', 'moreyeahs'))), 'OK', 'not an integrator plan');

  const made = await service.createChild(sec, { name: 'Gamma', slug: 'gamma', kind: 'business', plan: 'business', ownerEmail: 'g@x.test' });
  assert.equal(made.org.parentOrgId, id('secureco'));
  assert.match(made.invitation.link, /#\/invite\?token=/);
  assert.equal(await code(service.createChild(sec, { name: 'X', slug: 'x-1', kind: 'business', plan: 'internal', ownerEmail: 'x@x.test' })), 'VALIDATION');

  // A customer never gets more than the integrator has (review fix): Enterprise has no recorder, camera or
  // member limit, SecureCo's integrator plan has 25 / 256 / 100. Refused, and nothing is created.
  const above = await service.createChild(sec, { name: 'Big', slug: 'big-co', kind: 'business', plan: 'enterprise', ownerEmail: 'b@x.test' })
    .then(() => null, (err) => err);
  assert.equal(above?.code, 'ABOVE_PARENT');
  const over = above.details.limits.map((l) => l.key);
  for (const key of ['limit.recorders', 'limit.cameras', 'limit.members', 'limit.storageGb']) assert.ok(over.includes(key), key);
  assert.ok(!over.includes('limit.customerOrgs'), 'a customer has no customers of its own: not compared');
  assert.deepEqual(above.details.limits.find((l) => l.key === 'limit.recorders'), { key: 'limit.recorders', name: 'Recorders', plan: null, yours: 25 });
  assert.match(above.message, /more than your own plan/);
  assert.equal((await t.admin.query("select count(*)::int as n from app.orgs where slug = 'big-co'")).rows[0].n, 0);
  const fits = await service.createChild(sec, { name: 'Big', slug: 'big-co', kind: 'business', plan: 'pro', ownerEmail: 'b@x.test' });
  assert.equal(fits.org.planKey, 'pro', 'a plan within the integrator\'s own is fine');
  await t.admin.query(`insert into app.org_feature_overrides (org_id, feature_key, enabled, limit_value, reason, set_by)
    values ($1, 'limit.customerOrgs', true, 3, 'cap', $2)`, [id('secureco'), world.ids.users.super]);
  assert.equal(await code(service.createChild(sec, { name: 'D', slug: 'delta', kind: 'business', plan: 'pro', ownerEmail: 'd@x.test' })),
    'LIMIT_REACHED');
  const top = await service.createChild(await actor('super', 'platform'), { name: 'Top', slug: 'top-co', kind: 'business', plan: 'pro', ownerEmail: 't@x.test' });
  assert.equal(top.org.parentOrgId, null, 'from the platform org: a top-level org');
  assert.ok(audit.some((e) => e.action === 'customers.create' && e.orgId === id('secureco') && e.actorKind === 'user'));
});

test('reseller overrides: downward only, the cascade, limits capped by the parent, platform overrides left alone', async () => {
  const sec = await actor('sec-owner', 'secureco');
  const cases = [
    ['above the parent (its live.talk is off)', id('acme'), { featureKey: 'live.talk', on: true, reason: 'ask' }, 'FEATURE_BLOCKED'],
    ['a limit above its own', id('acme'), { featureKey: 'limit.recorders', limit: 100, reason: 'more' }, 'ABOVE_PARENT'],
    ['unlimited', id('acme'), { featureKey: 'limit.recorders', limit: null, reason: 'more' }, 'ABOVE_PARENT'],
    ['one set by platform staff', id('beta'), { featureKey: 'settings.write', on: false, reason: 'tidy' }, 'SET_BY_PLATFORM'],
    ['not its customer', id('moreyeahs'), { featureKey: 'live.ptz', on: false, reason: 'not yours' }, 'NOT_FOUND'],
    ['without confirming the cascade', id('acme'), { featureKey: 'sharing.grants', on: false, reason: 'plan b' }, 'CONFIRMATION_REQUIRED'],
  ];
  for (const [name, child, input, want] of cases) assert.equal(await code(service.setChildOverride(sec, child, input)), want, name);
  const r = await service.setChildOverride(sec, id('acme'), { featureKey: 'sharing.grants', on: false, reason: 'plan b', confirm: true });
  assert.ok(r.writes.length >= 2);
  const row = (await t.admin.query(`select set_by from app.org_feature_overrides where org_id = $1 and feature_key = 'sharing.grants'`,
    [id('acme')])).rows[0];
  assert.equal(row.set_by, world.ids.users['sec-owner']);
  assert.deepEqual((await service.setChildOverride(sec, id('acme'), { featureKey: 'limit.recorders', limit: 10, reason: 'tier' })).writes,
    [{ key: 'limit.recorders', on: true, limit: 10 }]);
  await service.clearChildOverride(sec, id('acme'), 'sharing.schedules');
  assert.equal(await code(service.clearChildOverride(sec, id('beta'), 'settings.write')), 'SET_BY_PLATFORM');
  assert.ok(audit.some((e) => e.action === 'org.override' && e.orgId === id('acme') && e.details.by === 'integrator'));
});

test('entering a customer org: the parent role\'s rights, read-only until elevated, never the org IP exemption', async () => {
  const sec = await actor('sec-owner', 'secureco');
  assert.equal(await code(service.enterChild(sec, { orgId: id('moreyeahs'), reason: 'checking cameras now' })), 'NOT_FOUND');
  const { session, token } = await service.enterChild(sec, { orgId: id('acme'), reason: 'customer says camera 3 is down' });
  assert.deepEqual([session.via, session.mode, session.writeAllowed], ['integrator', 'enter', false]);
  assert.ok(token);
  const read = (at = NOW) => t.systemFor('src/platform/support-sessions.js').system('platform-console', (q) => readSupport(q, session.id, at));
  const support = await read();
  assert.deepEqual([support.via, support.parentOrgId, support.parentPerms.has('customers.manage')], ['integrator', id('secureco'), true]);

  const principal = { kind: 'user', userId: world.ids.users['sec-owner'], authAt: NOW - 60e3, amr: ['pwd'], support };
  assert.equal(snapshotUserOf(principal), world.ids.users['sec-owner']);
  const acme = await snap('acme', 'sec-owner');
  const decide = (p, perm, res, ip = IPS.office) => can(p, perm, res, { now: NOW, ip }, acme);
  const cam = world.ref('A1#1');
  assert.equal(decide(principal, 'live.view', cam).allow, true);
  assert.equal(decide(principal, 'ptz.control', cam).code, 'SUPPORT_READ_ONLY');
  assert.equal(decide(principal, 'org.owner', world.ref('acme')).allow, false, 'never the customer\'s owner');
  assert.equal(decide({ ...principal, support: { ...support, orgId: id('moreyeahs') } }, 'live.view', cam).allow, false);

  assert.equal(await code(service.elevateChild(await actor('sec-owner', 'secureco', { stale: true }), session.id,
    { reason: 'restart the camera stream' })), 'STEP_UP_REQUIRED');
  const up = await service.elevateChild(sec, session.id, { reason: 'restart the camera stream' });
  assert.equal(up.writeAllowed, true);
  const fromInside = { ...sec, snapshot: acme, principal: { ...sec.principal, support } };
  assert.equal((await service.elevateChild(fromInside, session.id, { reason: 'asked from the banner' })).writeAllowed, true,
    'from inside the customer org (the request is judged there)');
  assert.equal(decide({ ...principal, support: await read() }, 'ptz.control', cam).allow, true);

  // customers.manage gone in the parent (here: its feature switched off platform-wide) ends the rights at once.
  await t.admin.query(`insert into app.platform_switches (feature_key, enabled, reason, changed_by)
    values ('integrator.customers', false, 'test', $1)`, [world.ids.users.super]);
  assert.equal(decide({ ...principal, support: await read() }, 'live.view', cam).allow, false, 'rights end with the parent role');
  await t.admin.query(`delete from app.platform_switches where feature_key = 'integrator.customers'`);

  const left = await service.leave(sec, session.id);
  assert.deepEqual([left.session.endedReason, typeof left.token], ['ended', 'string']);
  assert.ok(audit.some((e) => e.action === 'customers.enter' && e.orgId === id('secureco')));
});

test('entering Beta from outside its IP list gives nothing: only platform staff are exempt', async () => {
  const sec = await actor('sec-owner', 'secureco');
  const { session } = await service.enterChild(sec, { orgId: id('beta'), reason: 'customer says B1 is offline' });
  const support = await t.systemFor('src/platform/support-sessions.js').system('platform-console', (q) => readSupport(q, session.id, NOW));
  const principal = { kind: 'user', userId: world.ids.users['sec-owner'], authAt: NOW - 60e3, amr: ['pwd'], support };
  const beta = await snap('beta', 'sec-owner');
  assert.equal(can(principal, 'live.view', world.ref('B1#1'), { now: NOW, ip: IPS.other }, beta).code, 'IP_NOT_ALLOWED');
  assert.equal(can(principal, 'live.view', world.ref('B1#1'), { now: NOW, ip: IPS.office }, beta).allow, true);
  await service.leave(sec, session.id);
});
