// Metered limits (spec §6.3, T4.2): export minutes per calendar month (UTC) and stored bytes (clips and
// evidence packs), kept in app.usage_counters. Counts of rows are queried (limits.js); these are summed.
//
// Call sites (src/tenancy/usage-meter.js, for the clip and evidence code):
//   before an export starts:       checkExportMinutes(q, {orgId, entitlements, seconds, now, pendingMinutes})
//   when an export finishes:       recordExportMinutes(q, {orgId, seconds, now})   (the real length)
//   before a clip is recorded:     checkStorage(q, {orgId, entitlements, bytes, pendingBytes})  (its expected size)
//   when a clip or pack completes: addStorage(q, {orgId, bytes});  when one is deleted: removeStorage(…)
// pending*: what saves still running have reserved (the meter keeps those places), counted as used.
// Each must be called once per file; the counters do not know which files they have seen.

import { authorize, checkDeps, orgIdOf, runInOrg } from './actor.js';
import { TenancyError } from './errors.js';
import { countUsed, limitOf } from './limits.js';

/** limit.storageGb is in decimal gigabytes. */
export const GB = 1e9;
const SECONDS_PER_MINUTE = 60;

/** @param {number} now ms @returns {string} 'YYYY-MM' (UTC) */
export const monthKey = (now) => new Date(now).toISOString().slice(0, 7);

function checkAmount(name, value) {
  if (!Number.isFinite(value) || value < 0) throw new TypeError(`usage: ${name} must be a finite number >= 0`);
}

async function readCounter(q, orgId, metric, period) {
  const { rows } = await q.query(`select value from app.usage_counters where org_id = $1 and metric = $2
    and period = $3`, [orgId, metric, period]);
  return Number(rows[0]?.value ?? 0);
}

async function addToCounter(q, orgId, metric, period, delta) {
  await q.query(`insert into app.usage_counters as c (org_id, metric, period, value) values ($1, $2, $3, greatest($4::bigint, 0))
    on conflict (org_id, metric, period) do update set value = greatest(c.value + $4::bigint, 0)`,
  [orgId, metric, period, delta]);
}

/** Whole minutes, rounded up, as the export minutes are counted. */
export const toMinutes = (seconds) => Math.ceil(seconds / SECONDS_PER_MINUTE);
const toGb = (bytes) => Math.round((bytes / GB) * 100) / 100;
/** LIMIT_REACHED details: what saves still running have reserved, when there are any. */
const inProgress = (amount) => (amount > 0 ? { inProgress: amount } : {});

/**
 * Before an export: do `seconds` more fit in this month's minutes, next to the `pendingMinutes` exports still
 * running have reserved? Throws LIMIT_REACHED {limit, used, inProgress?}.
 * @param {import('../db/tx.js').Queryable} q
 * @param {{ orgId: string, entitlements: import('../features/entitlements.js').Entitlements, seconds: number,
 *   now: number, pendingMinutes?: number }} input
 * @returns {Promise<{ limit: number|null, used: number, remaining: number|null }>}
 */
export async function checkExportMinutes(q, { orgId, entitlements, seconds, now, pendingMinutes = 0 }) {
  checkAmount('seconds', seconds);
  checkAmount('pendingMinutes', pendingMinutes);
  const limit = limitOf(entitlements, 'limit.exportMinutesMonth');
  const used = await readCounter(q, orgId, 'export_minutes', monthKey(now));
  if (limit === null) return { limit: null, used, remaining: null };
  if (used + pendingMinutes + toMinutes(seconds) > limit) {
    throw new TenancyError('LIMIT_REACHED', { details: { limit, used, ...inProgress(pendingMinutes) } });
  }
  return { limit, used, remaining: limit - used - pendingMinutes };
}

/** When an export finishes: adds its real length (whole minutes, rounded up) to this month. */
export async function recordExportMinutes(q, { orgId, seconds, now }) {
  checkAmount('seconds', seconds);
  await addToCounter(q, orgId, 'export_minutes', monthKey(now), toMinutes(seconds));
}

/**
 * Before storing a file: does `bytes` more fit in limit.storageGb, next to the `pendingBytes` saves still running
 * have reserved? Throws LIMIT_REACHED {limit, used, inProgress?} (GB).
 * @returns {Promise<{ limit: number|null, used: number, usedBytes: number }>}  used in GB (2 decimals)
 */
export async function checkStorage(q, { orgId, entitlements, bytes, pendingBytes = 0 }) {
  checkAmount('bytes', bytes);
  checkAmount('pendingBytes', pendingBytes);
  const limit = limitOf(entitlements, 'limit.storageGb');
  const usedBytes = await readCounter(q, orgId, 'storage_bytes', 'all');
  if (limit !== null && usedBytes + pendingBytes + bytes > limit * GB) {
    throw new TenancyError('LIMIT_REACHED', { details: { limit, used: toGb(usedBytes), ...inProgress(toGb(pendingBytes)) } });
  }
  return { limit, used: toGb(usedBytes), usedBytes };
}

/** A clip or evidence pack was completed. */
export async function addStorage(q, { orgId, bytes }) {
  checkAmount('bytes', bytes);
  await addToCounter(q, orgId, 'storage_bytes', 'all', Math.round(bytes));
}

/** A clip or evidence pack was deleted (the counter never goes below zero). */
export async function removeStorage(q, { orgId, bytes }) {
  checkAmount('bytes', bytes);
  await addToCounter(q, orgId, 'storage_bytes', 'all', -Math.round(bytes));
}

/**
 * The metered limits with their use, ({max, used}; max null = unlimited).
 * @returns {Promise<Record<string, { max: number|null, used: number }>>}
 */
export async function usageSummary(q, { orgId, entitlements, now }) {
  return {
    'limit.exportMinutesMonth': { max: limitOf(entitlements, 'limit.exportMinutesMonth'),
      used: await readCounter(q, orgId, 'export_minutes', monthKey(now)) },
    'limit.storageGb': { max: limitOf(entitlements, 'limit.storageGb'),
      used: toGb(await readCounter(q, orgId, 'storage_bytes', 'all')) },
  };
}

/**
 * GET /api/orgs/:org/usage: how much of each limit the org uses now, by limit key. Limits that are not an
 * amount used (days kept) or are not counted here (open streams, customer orgs) are left out.
 * @param {import('./actor.js').Deps} deps
 */
export function createUsageService(deps) {
  checkDeps(deps);
  return Object.freeze({
    /** @param {import('./actor.js').Actor} actor @returns {Promise<Record<string, number>>} */
    async current(actor) {
      authorize(actor, 'members.read');
      const orgId = orgIdOf(actor);
      // Nothing is written; app.count_views only counts for the org the transaction may write.
      return runInOrg(deps, actor, { write: true }, async (q) => {
        const metered = await usageSummary(q, { orgId, entitlements: actor.snapshot.entitlements, now: actor.ctx.now });
        const summed = Object.fromEntries(Object.entries(metered).map(([key, { used }]) => [key, used]));
        return Object.freeze({ ...(await countUsed(q, orgId)), ...summed });
      });
    },
  });
}
