// T4.3: the platform features service (spec §6, §11.7 "Features"): the catalogue and plans; plan values;
// per-org overrides with a reason and an expiry; kill switches. Every switch change goes through the
// planner (src/features/dependencies.js), so dependent switches change together: turning one on turns on
// what it needs, turning one off turns off what needs it. When other switches change too, the caller must
// confirm (CONFIRMATION_REQUIRED lists them first). platform_state and orgs.policy_version are bumped by the
// database triggers (0011), so every snapshot sees the change on its next request.

import { z } from 'zod';
import { FEATURES, FEATURE_KEYS } from '../features/catalogue.js';
import { ceilingFor, planToggle } from '../features/dependencies.js';
import { readSnapshot } from '../policy/snapshot.js';
import { parseInput } from '../tenancy/errors.js';
import { checkPlatformDeps, platformAudit, readOrg, refuse, requirePlatform } from './common.js';

const featureKey = z.string().refine((k) => Object.hasOwn(FEATURES, k), { message: 'Unknown feature.' });
const limitValue = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable();
const planSwitchSchema = z.strictObject({ planKey: z.string().min(1).max(40), featureKey, on: z.boolean(),
  confirm: z.boolean().optional() });
const planLimitSchema = z.strictObject({ planKey: z.string().min(1).max(40), featureKey, limit: limitValue });
const overrideSchema = z.strictObject({
  orgId: z.string(), featureKey, on: z.boolean().optional(), limit: limitValue.optional(),
  reason: z.string().trim().min(3).max(300), expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  confirm: z.boolean().optional(),
});
const killSchema = z.strictObject({ featureKey, enabled: z.boolean(), reason: z.string().trim().min(3).max(500) });

/** The planner's refusal as a service error. */
function blocked(result) {
  return refuse(result.code, 409, { blocker: result.blocker, blockedBy: result.blockedBy });
}

/** Other switches change too: the caller must have seen the list and confirmed. */
function needsConfirm(result, confirmed) {
  if (result.needsConfirmation && confirmed !== true) {
    throw refuse('CONFIRMATION_REQUIRED', 409, { changes: result.changes },
      'Other features change with this one. Confirm to apply all of them.');
  }
}

async function planValues(q, planKey) {
  const { rows } = await q.query(`select feature_key, enabled, limit_value::text as limit_value from app.plan_features
    where plan_key = $1`, [planKey]);
  return new Map(rows.map((r) => [r.feature_key, { enabled: r.enabled, limit: r.limit_value === null ? null : Number(r.limit_value) }]));
}

async function requirePlan(q, planKey) {
  const { rows } = await q.query('select key from app.plans where key = $1', [planKey]);
  if (!rows[0]) throw refuse('NOT_FOUND', 404);
}

const upsertPlanValue = (q, planKey, key, enabled, limit) => q.query(`insert into app.plan_features
    (plan_key, feature_key, enabled, limit_value) values ($1, $2, $3, $4)
  on conflict (plan_key, feature_key) do update set enabled = excluded.enabled, limit_value = excluded.limit_value`,
[planKey, key, enabled, limit]);

/** The org's effective entitlements, its parent's, and the kill switches (for the planner's ceiling). */
async function orgState(q, org, now) {
  const own = await readSnapshot(q, { orgId: org.id, userId: null, now });
  const parent = org.parentOrgId ? (await readSnapshot(q, { orgId: org.parentOrgId, userId: null, now })).snapshot : null;
  const switchedOff = (await q.query('select feature_key from app.platform_switches where not enabled')).rows
    .map((r) => r.feature_key);
  return { entitlements: own.snapshot.entitlements, parent: parent?.entitlements ?? null, switchedOff };
}

/** @param {import('./common.js').PlatformDeps} deps */
export function createFeaturesService(deps) {
  checkPlatformDeps(deps);
  const run = (fn) => deps.sys.system('platform-console', fn);

  return Object.freeze({
    /** The catalogue, every plan with its values, and the kill switches. Needs platform.orgs.read. */
    async catalogue(actor) {
      requirePlatform(actor, 'platform.orgs.read');
      return run(async (q) => {
        const plans = (await q.query('select key, name, description, is_builtin from app.plans order by key')).rows;
        const values = (await q.query(`select plan_key, feature_key, enabled, limit_value::text as limit_value
          from app.plan_features`)).rows;
        const switches = (await q.query(`select feature_key, enabled, reason, changed_at from app.platform_switches
          order by feature_key`)).rows;
        return {
          features: FEATURE_KEYS.map((k) => ({ ...FEATURES[k] })),
          plans: plans.map((p) => ({ key: p.key, name: p.name, description: p.description, isBuiltin: p.is_builtin,
            values: Object.fromEntries(values.filter((v) => v.plan_key === p.key).map((v) => [v.feature_key,
              { enabled: v.enabled, limit: v.limit_value === null ? null : Number(v.limit_value) }])) })),
          killSwitches: switches.map((s) => ({ featureKey: s.feature_key, enabled: s.enabled, reason: s.reason,
            changedAt: s.changed_at instanceof Date ? s.changed_at.toISOString() : s.changed_at })),
        };
      });
    },

    /** A plan's switch, with its cascade. Needs platform.features.manage (step-up). */
    async setPlanSwitch(actor, input) {
      const body = parseInput(planSwitchSchema, input);
      requirePlatform(actor, 'platform.features.manage');
      if (FEATURES[body.featureKey].kind !== 'switch') throw refuse('VALIDATION', 400, { featureKey: 'not a switch' });
      return run(async (q) => {
        await requirePlan(q, body.planKey);
        const ceiling = ceilingFor({ orgKind: body.planKey === 'internal' ? 'platform' : 'business' });
        const result = planToggle({ current: await planValues(q, body.planKey), key: body.featureKey, on: body.on, ceiling });
        if (!result.ok) throw blocked(result);
        needsConfirm(result, body.confirm);
        for (const c of [{ key: body.featureKey, on: body.on }, ...result.changes]) {
          await upsertPlanValue(q, body.planKey, c.key, c.on, null);
        }
        await platformAudit(deps, actor, q, { orgId: null, action: 'platform.plan.feature', resourceType: 'plan',
          resourceId: body.planKey, details: { featureKey: body.featureKey, on: body.on, changes: result.changes } });
        return { planKey: body.planKey, featureKey: body.featureKey, on: body.on, changes: result.changes };
      });
    },

    /** A plan's limit (null: unlimited). Needs platform.features.manage (step-up). */
    async setPlanLimit(actor, input) {
      const body = parseInput(planLimitSchema, input);
      requirePlatform(actor, 'platform.features.manage');
      if (FEATURES[body.featureKey].kind !== 'limit') throw refuse('VALIDATION', 400, { featureKey: 'not a limit' });
      return run(async (q) => {
        await requirePlan(q, body.planKey);
        await upsertPlanValue(q, body.planKey, body.featureKey, true, body.limit);
        await platformAudit(deps, actor, q, { orgId: null, action: 'platform.plan.limit', resourceType: 'plan',
          resourceId: body.planKey, details: { featureKey: body.featureKey, limit: body.limit } });
        return { planKey: body.planKey, featureKey: body.featureKey, limit: body.limit };
      });
    },

    /** One org's table: plan, override, effective value and its source, per feature. Needs platform.orgs.read. */
    async orgEntitlements(actor, orgId) {
      return run(async (q) => {
        const org = await readOrg(q, orgId);
        requirePlatform(actor, 'platform.orgs.read', org);
        const plan = await planValues(q, org.planKey);
        const overrides = new Map((await q.query(`select feature_key, enabled, limit_value::text as limit_value, reason,
          expires_at from app.org_feature_overrides where org_id = $1`, [org.id])).rows.map((r) => [r.feature_key, r]));
        const { entitlements } = await orgState(q, org, actor.ctx.now);
        return FEATURE_KEYS.map((key) => {
          const o = overrides.get(key);
          return { key, plan: plan.get(key) ?? { enabled: false, limit: FEATURES[key].kind === 'limit' ? 0 : null },
            override: o ? { enabled: o.enabled, limit: o.limit_value === null ? null : Number(o.limit_value),
              reason: o.reason, expiresAt: o.expires_at ? new Date(o.expires_at).toISOString() : null } : null,
            effective: { ...entitlements.get(key) } };
        });
      });
    },

    /**
     * A per-org override: a switch on or off (with its cascade, one override per changed switch, under the
     * org's ceiling) or a limit value. Needs platform.features.manage on the org (step-up, staff scope).
     */
    async setOrgOverride(actor, input) {
      const body = parseInput(overrideSchema, input);
      const kind = FEATURES[body.featureKey].kind;
      if ((kind === 'switch') !== (body.on !== undefined) || (kind === 'limit') !== (body.limit !== undefined)) {
        throw refuse('VALIDATION', 400, { featureKey: kind === 'switch' ? 'give on' : 'give limit' });
      }
      const expiresAt = body.expiresAt ? Date.parse(body.expiresAt) : null;
      if (expiresAt !== null && expiresAt <= actor.ctx.now) throw refuse('VALIDATION', 400, { expiresAt: 'in the past' });
      return run(async (q) => {
        const org = await readOrg(q, body.orgId);
        requirePlatform(actor, 'platform.features.manage', org);
        const writes = kind === 'limit' ? [{ key: body.featureKey, on: true, limit: body.limit }]
          : await switchWrites(q, org, body, actor.ctx.now);
        for (const w of writes) {
          await q.query(`insert into app.org_feature_overrides (org_id, feature_key, enabled, limit_value, reason,
              expires_at, set_by) values ($1, $2, $3, $4, $5, $6, $7)
            on conflict (org_id, feature_key) do update set enabled = excluded.enabled, limit_value = excluded.limit_value,
              reason = excluded.reason, expires_at = excluded.expires_at, set_by = excluded.set_by, set_at = now()`,
          [org.id, w.key, w.on, w.limit ?? null, body.reason, body.expiresAt ?? null, actor.principal.userId]);
        }
        await platformAudit(deps, actor, q, { orgId: org.id, action: 'platform.org.override', resourceType: 'org',
          resourceId: org.id, details: { featureKey: body.featureKey, writes, reason: body.reason, expiresAt: body.expiresAt ?? null } });
        return { orgId: org.id, writes };
      });
    },

    /** Removes an org's override (the plan applies again). Needs platform.features.manage on the org. */
    async clearOrgOverride(actor, { orgId, featureKey: key } = {}) {
      parseInput(z.strictObject({ orgId: z.string(), featureKey }), { orgId, featureKey: key });
      return run(async (q) => {
        const org = await readOrg(q, orgId);
        requirePlatform(actor, 'platform.features.manage', org);
        const { rowCount } = await q.query('delete from app.org_feature_overrides where org_id = $1 and feature_key = $2',
          [org.id, key]);
        if (rowCount === 0) throw refuse('NOT_FOUND', 404);
        await platformAudit(deps, actor, q, { orgId: org.id, action: 'platform.org.override.clear', resourceType: 'org',
          resourceId: org.id, details: { featureKey: key } });
        return { orgId: org.id, featureKey: key };
      });
    },

    /**
     * A global kill switch (enabled false turns the feature off for every org, its dependents with it, as
     * entitlements resolve requires). Needs platform.killSwitch: a passkey step-up (or TOTP behind the flag).
     */
    async setKillSwitch(actor, input) {
      const body = parseInput(killSchema, input);
      requirePlatform(actor, 'platform.killSwitch');
      return run(async (q) => {
        await q.query(`insert into app.platform_switches (feature_key, enabled, reason, changed_by) values ($1, $2, $3, $4)
          on conflict (feature_key) do update set enabled = excluded.enabled, reason = excluded.reason,
            changed_by = excluded.changed_by, changed_at = now()`, [body.featureKey, body.enabled, body.reason,
          actor.principal.userId]);
        await platformAudit(deps, actor, q, { orgId: null, action: 'platform.kill_switch', resourceType: 'feature',
          resourceId: body.featureKey, details: { enabled: body.enabled, reason: body.reason } });
        return { featureKey: body.featureKey, enabled: body.enabled };
      });
    },
  });
}

// A switch override: the planner on the org's effective values, under its ceiling (kill switches,
// platform-only, the parent). One write per switch that changes, the asked one first.
async function switchWrites(q, org, body, now) {
  const state = await orgState(q, org, now);
  const ceiling = ceilingFor({ orgKind: org.kind, switchedOff: state.switchedOff, parent: state.parent });
  const result = planToggle({ current: state.entitlements, key: body.featureKey, on: body.on, ceiling });
  if (!result.ok) throw blocked(result);
  needsConfirm(result, body.confirm);
  return [{ key: body.featureKey, on: body.on }, ...result.changes.map((c) => ({ key: c.key, on: c.on }))];
}
