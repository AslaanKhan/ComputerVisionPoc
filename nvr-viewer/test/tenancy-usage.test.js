// Metered limits (T4.2, spec §6.3): export minutes per month and stored bytes, kept in usage_counters.
// The export is checked against the minutes left before it starts; the counter grows by the real length
// when it finishes. Storage grows when a file completes and shrinks when it is deleted.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTenancyDb, makeOrg, actorFor, NOW } from './helpers/tenancy-fixture.js';
import {
  monthKey, checkExportMinutes, recordExportMinutes, checkStorage, addStorage, removeStorage, usageSummary, GB,
} from '../src/tenancy/usage.js';

let t; let pro; let free; let proEnts; let freeEnts;
before(async () => {
  t = await openTenancyDb();
  pro = await makeOrg(t, 'usage-pro', { plan: 'pro' });    // 120 export minutes a month, 10 GB
  free = await makeOrg(t, 'usage-free', { plan: 'free' }); // 0 export minutes, 1 GB
  proEnts = (await actorFor(t, pro.org, pro.owner)).snapshot.entitlements;
  freeEnts = (await actorFor(t, free.org, free.owner)).snapshot.entitlements;
});
after(() => t.close());

const inOrg = (org, fn) => t.db.tenant({ orgIds: [org], writeOrgId: org }, fn);

async function refused(fn) {
  try { await fn(); } catch (err) { return err; }
  assert.fail('expected a refusal');
}

test('monthKey is the UTC month', () => {
  assert.equal(monthKey(Date.UTC(2026, 11, 31, 23, 59)), '2026-12');
  assert.equal(monthKey(Date.UTC(2027, 0, 1, 0, 0)), '2027-01');
});

test('export minutes: checked before, counted after (rounded up), per month', async () => {
  const before = await inOrg(pro.org, (q) => checkExportMinutes(q, { orgId: pro.org, entitlements: proEnts,
    seconds: 600, now: NOW }));
  assert.deepEqual(before, { limit: 120, used: 0, remaining: 120 });
  await inOrg(pro.org, (q) => recordExportMinutes(q, { orgId: pro.org, seconds: 61, now: NOW }));
  await inOrg(pro.org, (q) => recordExportMinutes(q, { orgId: pro.org, seconds: 115 * 60, now: NOW }));
  const err = await refused(() => inOrg(pro.org, (q) => checkExportMinutes(q, { orgId: pro.org,
    entitlements: proEnts, seconds: 4 * 60, now: NOW })));
  assert.equal(err.code, 'LIMIT_REACHED');
  assert.deepEqual(err.details, { limit: 120, used: 117 });
  // A new month starts again.
  const nextMonth = Date.UTC(2027, 0, 2);
  const fresh = await inOrg(pro.org, (q) => checkExportMinutes(q, { orgId: pro.org, entitlements: proEnts,
    seconds: 600, now: nextMonth }));
  assert.equal(fresh.used, 0);
  const none = await refused(() => inOrg(free.org, (q) => checkExportMinutes(q, { orgId: free.org,
    entitlements: freeEnts, seconds: 1, now: NOW })));
  assert.deepEqual(none.details, { limit: 0, used: 0 });
});

test('storage: added on completion, subtracted on deletion (never below zero), checked against GB', async () => {
  await inOrg(free.org, (q) => addStorage(q, { orgId: free.org, bytes: 0.75 * GB }));
  const ok = await inOrg(free.org, (q) => checkStorage(q, { orgId: free.org, entitlements: freeEnts, bytes: 0.2 * GB }));
  assert.deepEqual(ok, { limit: 1, used: 0.75, usedBytes: 0.75 * GB });
  const err = await refused(() => inOrg(free.org, (q) => checkStorage(q, { orgId: free.org, entitlements: freeEnts,
    bytes: 0.3 * GB })));
  assert.equal(err.code, 'LIMIT_REACHED');
  assert.deepEqual(err.details, { limit: 1, used: 0.75 });
  await inOrg(free.org, (q) => removeStorage(q, { orgId: free.org, bytes: 0.5 * GB }));
  await inOrg(free.org, (q) => removeStorage(q, { orgId: free.org, bytes: 5 * GB }));
  const after = await inOrg(free.org, (q) => checkStorage(q, { orgId: free.org, entitlements: freeEnts, bytes: 1 }));
  assert.equal(after.usedBytes, 0);
});

test('bad amounts are programming errors', async () => {
  await assert.rejects(inOrg(pro.org, (q) => addStorage(q, { orgId: pro.org, bytes: -1 })), TypeError);
  await assert.rejects(inOrg(pro.org, (q) => recordExportMinutes(q, { orgId: pro.org, seconds: Number.NaN, now: NOW })),
    TypeError);
});

test('usageSummary: every metered limit with its use, for GET /usage', async () => {
  const summary = await inOrg(pro.org, (q) => usageSummary(q, { orgId: pro.org, entitlements: proEnts, now: NOW }));
  assert.deepEqual(summary, {
    'limit.exportMinutesMonth': { max: 120, used: 117 },
    'limit.storageGb': { max: 10, used: 0 },
  });
});

test('unlimited plans are never refused', async () => {
  const ent = await makeOrg(t, 'usage-int', { plan: 'internal' });
  const ents = (await actorFor(t, ent.org, ent.owner)).snapshot.entitlements;
  const r = await inOrg(ent.org, (q) => checkExportMinutes(q, { orgId: ent.org, entitlements: ents, seconds: 1e7, now: NOW }));
  assert.equal(r.limit, null);
  assert.equal(r.remaining, null);
});
