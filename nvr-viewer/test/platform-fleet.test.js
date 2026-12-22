// T7.2: an integrator's fleet view across its customer orgs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './helpers/test-db.js';
import { buildTenancy, DAY, IPS } from './fixtures/tenancy.js';
import { createFleetService } from '../src/platform/fleet.js';
import { readSnapshot } from '../src/policy/snapshot.js';

const NOW = DAY + 2 * 3600e3;
let t;
let world;
const STATUS = new Map([['a1000001', { online: true }], ['a2000002', { online: false }], ['b1000001', { online: true }],
  ['e1000001', { online: true }]]);

before(async () => {
  t = await openTestDb();
  world = await buildTenancy(t);
});
after(async () => { await t?.close(); });

async function actor(user, orgKey) {
  const { snapshot } = await t.systemFor('src/policy/snapshot.js').system('policy-load', (q) => readSnapshot(q,
    { orgId: world.ids.orgs[orgKey], userId: world.ids.users[user], now: NOW }));
  return { principal: { kind: 'user', userId: world.ids.users[user], authAt: NOW - 60e3, amr: ['pwd'] }, snapshot,
    ctx: { now: NOW, ip: IPS.office } };
}
const service = (status) => createFleetService({ sys: t.systemFor('src/platform/fleet.js'), status });
const code = async (promise) => promise.then(() => 'OK', (err) => err.code ?? err.message);
const override = (org, key, on) => t.admin.query(`insert into app.org_feature_overrides (org_id, feature_key, enabled, reason, set_by)
  values ($1, $2, $3, 'test', $4) on conflict (org_id, feature_key) do update set enabled = excluded.enabled`,
[world.ids.orgs[org], key, on, world.ids.users.super]);

test('the fleet: each customer org\'s recorders, online and offline, cameras, last seen; totals', async () => {
  const { items, totals } = await service(async () => STATUS).fleet(await actor('sec-owner', 'secureco'));
  assert.deepEqual(items.map((i) => [i.org.slug, i.recorders, i.health.online, i.health.offline, i.health.cameras]),
    [['acme', 2, 1, 1, 6], ['beta', 1, 1, 0, 2]]);
  assert.match(items[0].health.lastSeenAt, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(totals, { orgs: 2, recorders: 3, online: 2, offline: 1, cameras: 8 });
  assert.ok(!items.some((i) => i.org.slug === 'moreyeahs'), 'only its own customers (M1 is not counted)');
});

test('without a live status source, online is unknown; a customer without recorder health shows counts only', async () => {
  await override('beta', 'health.recorder', false);
  const { items, totals } = await service().fleet(await actor('sec-owner', 'secureco'));
  assert.deepEqual([items[0].health.online, items[0].health.offline], [null, null]);
  assert.deepEqual([items[1].org.slug, items[1].recorders, items[1].health], ['beta', 1, null]);
  assert.deepEqual(totals, { orgs: 2, recorders: 3, online: null, offline: null, cameras: 6 });
});

test('refused outside the caller\'s rights: not an integrator, or the integrator\'s plan without the fleet view', async () => {
  assert.notEqual(await code(service().fleet(await actor('my-owner', 'moreyeahs'))), 'OK');
  await override('secureco', 'health.fleet', false);
  assert.equal(await code(service().fleet(await actor('sec-owner', 'secureco'))), 'NOT_IN_PLAN');
});
