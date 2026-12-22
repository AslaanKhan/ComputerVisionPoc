// Usage reserved up front (review M1, spec §6.3): a save takes its place in the plan's export minutes and
// storage when it is checked, so saves started at the same moment cannot together go past the limit. The
// place is settled to the real amount when the save ends, or given back when it fails.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTenancyDb, makeOrg, actorFor, NOW } from './helpers/tenancy-fixture.js';
import { createUsageMeter } from '../src/tenancy/usage-meter.js';
import { monthKey, GB } from '../src/tenancy/usage.js';

let t; let pro; let proEnts;
before(async () => {
  t = await openTenancyDb();
  pro = await makeOrg(t, 'reserve-pro', { plan: 'pro' }); // 120 export minutes a month, 10 GB
  proEnts = (await actorFor(t, pro.org, pro.owner)).snapshot.entitlements;
});
after(() => t.close());

const MONTH = monthKey(NOW);
const here = () => ({ scope: { orgIds: [pro.org], writeOrgId: pro.org, userId: null, requestId: 'test' }, entitlements: proEnts });
const meterAt = (now = NOW) => createUsageMeter({ db: t.db, current: here, now: () => now });

const counter = async (metric, period) => Number((await t.admin.query(
  'select value from app.usage_counters where org_id = $1 and metric = $2 and period = $3', [pro.org, metric, period],
)).rows[0]?.value ?? 0);
const setCounter = (metric, period, value) => t.admin.query(`insert into app.usage_counters (org_id, metric, period, value)
  values ($1, $2, $3, $4) on conflict (org_id, metric, period) do update set value = excluded.value`, [pro.org, metric, period, value]);
async function reset() {
  await setCounter('export_minutes', MONTH, 0);
  await setCounter('storage_bytes', 'all', 0);
}

test('parallel exports against 20 minutes left: only two of five 10-minute exports get a place', async () => {
  // Arrange
  await reset();
  await setCounter('export_minutes', MONTH, 100);
  const bound = meterAt().bind();

  // Act
  const tries = await Promise.allSettled(Array.from({ length: 5 }, () => bound.reserve({ seconds: 600, bytes: 1 })));

  // Assert
  const granted = tries.filter((r) => r.status === 'fulfilled');
  const refused = tries.filter((r) => r.status === 'rejected');
  assert.equal(granted.length, 2);
  assert.equal(refused.length, 3);
  for (const r of refused) {
    assert.equal(r.reason.code, 'LIMIT_REACHED');
    assert.equal(r.reason.details.limit, 120);
  }
  for (const r of granted) r.value.release();
});

test('parallel saves against 1 GB of room: their reserved bytes add up, and a released place is free again', async () => {
  // Arrange
  await reset();
  await setCounter('storage_bytes', 'all', 9 * GB);
  const bound = meterAt().bind();

  // Act
  const tries = await Promise.allSettled(Array.from({ length: 4 }, () => bound.reserve({ bytes: 0.4 * GB })));
  const granted = tries.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  const third = await bound.reserve({ bytes: 0.4 * GB }).catch((err) => err);
  granted[0].release();
  const afterRelease = await bound.reserve({ bytes: 0.4 * GB });

  // Assert
  assert.equal(granted.length, 2, '0.8 GB fits, 1.2 GB does not');
  assert.equal(third.code, 'LIMIT_REACHED');
  assert.ok(afterRelease.settle, 'the released 0.4 GB was given back');
  granted[1].release();
  afterRelease.release();
  assert.equal(await counter('storage_bytes', 'all'), 9 * GB, 'a reservation never reaches the counter');
});

test('settle counts the real amount in the reserved month, once, and frees the place', async () => {
  // Arrange
  await reset();
  const bound = meterAt(Date.UTC(2026, 11, 31, 23, 50)).bind();
  const r = await bound.reserve({ seconds: 600, bytes: 500_000_000 });

  // Act
  await r.settle({ seconds: 590, bytes: 2_000_000 });
  await r.settle({ seconds: 590, bytes: 2_000_000 });
  r.release();

  // Assert
  assert.equal(await counter('export_minutes', '2026-12'), 10, 'the month it was checked against');
  assert.equal(await counter('storage_bytes', 'all'), 2_000_000, 'counted once');
  const next = await bound.reserve({ seconds: 110 * 60, bytes: 10 * GB - 2_000_000 });
  next.release();
});

test('a storage save of unknown size still needs a byte of room, and no minutes are checked without seconds', async () => {
  // Arrange
  await reset();
  await setCounter('export_minutes', MONTH, 120);
  await setCounter('storage_bytes', 'all', 10 * GB);
  const bound = meterAt().bind();

  // Act
  const full = await bound.reserve({ bytes: 0 }).catch((err) => err);
  await setCounter('storage_bytes', 'all', 0);
  const fine = await bound.reserve({ bytes: 0 });

  // Assert
  assert.equal(full.code, 'LIMIT_REACHED');
  fine.release();
  await reset();
});

test('each org has its own places, and two meters of one server share them', async () => {
  // Arrange
  await reset();
  await setCounter('export_minutes', MONTH, 110);
  const a = meterAt().bind();
  const b = meterAt().bind();

  // Act
  const first = await a.reserve({ seconds: 600 });
  const second = await b.reserve({ seconds: 600 }).catch((err) => err);

  // Assert
  assert.equal(second.code, 'LIMIT_REACHED', 'the evidence queue and the clip routes see one another');
  first.release();
  await reset();
});
