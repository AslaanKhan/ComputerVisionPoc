// The feature half of the catalogue sync at startup (spec §3.3, T1.5): the code's features, built-in
// plans and their values, written into the global tables so overrides have foreign keys and the platform
// console can show them.
//
// Rules:
// - Features: the code is the source of truth. Missing keys are inserted and changed ones updated. A key
//   that is in the database but no longer in the code is never deleted (something may reference it); it
//   is reported instead.
// - Built-in plans: inserted when missing; name and description follow the code.
// - Plan values (plan_features): rows missing for a built-in plan are inserted from the code, but an
//   existing row is never changed. After the first seed, plan values belong to the platform console
//   (§11.7), and a startup must not undo its edits. Custom plans are never touched.
//
// Every function takes `q`, the transaction the caller opened (db.system(), §2.1): this module does no
// connection handling of its own.

import { FEATURES, FEATURE_KEYS } from './catalogue.js';
import { PLANS, PLAN_KEYS } from './plans.js';

/** @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, any>[] }> }} Queryable */

const sameValue = (a, b) => (Array.isArray(a) || Array.isArray(b)
  ? JSON.stringify(a ?? []) === JSON.stringify(b ?? [])
  : a === b);

/**
 * Compare rows from the database with the rows the code wants.
 * @template {Record<string, any>} R
 * @param {Record<string, any>[]} current
 * @param {R[]} desired
 * @param {{ keyOf: (row: Record<string, any>) => string, fields: string[],
 *   normalize?: Record<string, (v: unknown) => unknown> }} options
 *   normalize: per field, turns a database value into the code's form (e.g. bigint text into a number).
 * @returns {{ inserts: R[], updates: R[], extras: Record<string, any>[] }}
 */
export function diffRows(current, desired, { keyOf, fields, normalize = {} }) {
  const byKey = new Map(current.map((row) => [keyOf(row), row]));
  const wanted = new Set(desired.map(keyOf));
  const norm = (field, v) => (normalize[field] ? normalize[field](v) : v);
  const inserts = [];
  const updates = [];
  for (const row of desired) {
    const have = byKey.get(keyOf(row));
    if (!have) inserts.push(row);
    else if (fields.some((f) => !sameValue(norm(f, have[f]), row[f]))) updates.push(row);
  }
  return { inserts, updates, extras: current.filter((row) => !wanted.has(keyOf(row))) };
}

/** @returns {{ key: string, kind: string, category: string, name: string, description: string,
 *   platform_only: boolean, requires: string[], unit: string|null }[]} */
export function desiredFeatureRows() {
  return FEATURE_KEYS.map((key) => {
    const f = FEATURES[key];
    return { key, kind: f.kind, category: f.category, name: f.name, description: f.description,
      platform_only: f.platformOnly, requires: [...f.requires], unit: f.unit };
  });
}

/** @returns {{ key: string, name: string, description: string }[]} */
export function desiredPlanRows() {
  return PLAN_KEYS.map((key) => ({ key, name: PLANS[key].name, description: PLANS[key].description }));
}

/** @returns {{ plan_key: string, feature_key: string, enabled: boolean, limit_value: number|null }[]} */
export function desiredPlanFeatureRows() {
  return PLAN_KEYS.flatMap((planKey) => [...PLANS[planKey].features].map(([featureKey, v]) => ({
    plan_key: planKey, feature_key: featureKey, enabled: v.enabled, limit_value: v.limit,
  })));
}

const FEATURE_FIELDS = ['kind', 'category', 'name', 'description', 'platform_only', 'requires', 'unit'];

async function syncFeatures(q) {
  const current = (await q.query(`select key, kind, category, name, description, platform_only, requires, unit
    from app.features`)).rows;
  const d = diffRows(current, desiredFeatureRows(), { keyOf: (r) => r.key, fields: FEATURE_FIELDS });
  for (const r of [...d.inserts, ...d.updates]) {
    await q.query(`insert into app.features (key, kind, category, name, description, platform_only, requires, unit)
      values ($1, $2, $3, $4, $5, $6, $7, $8)
      on conflict (key) do update set kind = excluded.kind, category = excluded.category, name = excluded.name,
        description = excluded.description, platform_only = excluded.platform_only, requires = excluded.requires,
        unit = excluded.unit`,
    [r.key, r.kind, r.category, r.name, r.description, r.platform_only, r.requires, r.unit]);
  }
  return { changed: d.inserts.length + d.updates.length, unknown: d.extras.map((r) => r.key).sort() };
}

async function syncPlans(q) {
  const current = (await q.query('select key, name, description from app.plans where is_builtin')).rows;
  const d = diffRows(current, desiredPlanRows(), { keyOf: (r) => r.key, fields: ['name', 'description'] });
  for (const r of [...d.inserts, ...d.updates]) {
    await q.query(`insert into app.plans (key, name, description, is_builtin) values ($1, $2, $3, true)
      on conflict (key) do update set name = excluded.name, description = excluded.description, is_builtin = true`,
    [r.key, r.name, r.description]);
  }
  return d.inserts.length + d.updates.length;
}

async function syncPlanFeatures(q) {
  const current = (await q.query(`select pf.plan_key, pf.feature_key from app.plan_features pf
    join app.plans p on p.key = pf.plan_key where p.is_builtin`)).rows;
  const keyOf = (r) => `${r.plan_key}/${r.feature_key}`;
  const { inserts } = diffRows(current, desiredPlanFeatureRows(), { keyOf, fields: [] });
  if (inserts.length === 0) return 0;
  await q.query(`insert into app.plan_features (plan_key, feature_key, enabled, limit_value)
    select * from unnest($1::text[], $2::text[], $3::boolean[], $4::bigint[]) on conflict do nothing`,
  [inserts.map((r) => r.plan_key), inserts.map((r) => r.feature_key), inserts.map((r) => r.enabled),
    inserts.map((r) => r.limit_value)]);
  return inserts.length;
}

/**
 * Sync features, built-in plans and their missing values. Call inside the caller's transaction.
 * @param {Queryable} q
 * @returns {Promise<{ counts: { features: number, plans: number, planFeatures: number },
 *   unknownFeatures: string[] }>}
 */
export async function syncFeatureCatalogue(q) {
  const features = await syncFeatures(q);
  const plans = await syncPlans(q);
  const planFeatures = await syncPlanFeatures(q);
  return { counts: { features: features.changed, plans, planFeatures }, unknownFeatures: features.unknown };
}
