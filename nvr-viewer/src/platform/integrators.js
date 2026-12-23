// T7.1: integrators (spec §6.4, §12 /api/orgs/:org/children). An integrator's people with customers.manage
// (plan feature integrator.customers) create and list its customer orgs (limit.customerOrgs), enter them,
// and adjust their switches downward (the reseller overrides, capped by the integrator's own values).
//
// The actor is the tenancy actor of the integrator (the parent): { principal, snapshot, ctx }. Customer orgs
// are invisible to nvr_app (RLS), so the work runs as nvr_system (db.system('platform-console')) after can()
// has authorised customers.manage in the parent. The platform org (customers.manage through the internal
// plan) creates top-level orgs here, never children (decision 2026-12-22).
//
// Entering a customer org is a support session with via 'integrator' (same banner, same read-only default,
// write after elevation with a fresh sign-in, same audit); its rights are the person's role in the parent,
// re-read on every request (support-sessions.readSupport), minus ownership and billing (policy/rights.js).

import { z } from 'zod';
import { plainName } from '../identity/names.js';
import { FEATURES } from '../features/catalogue.js';
import { isFreshAuth } from '../policy/platform.js';
import { authorize, orgIdOf } from '../tenancy/actor.js';
import { checkLimit } from '../tenancy/limits.js';
import { TenancyError, fromDeny, parseInput, rethrowDb } from '../tenancy/errors.js';
import { uuid } from '../tenancy/validate.js';
import { deny } from '../policy/decision.js';
import { NO_AUDIT, ORG_COLUMNS, checkOrgKeys, checkPlatformDeps, orgSlug, readOrg, refuse, toOrg } from './common.js';
import { requireOrgPlan, requireParent } from './orgs.js';
import { checkOverrideInput, overrideWrites, writeOverrides } from './overrides.js';
import { createOwnerInvitation } from './owner-invitation.js';
import { LIMITS, RETURNING, finish, liveRow, notBusy, notifyOwners, parentRights, relink, toView, elevateReason } from './support-sessions.js';

const PERM = 'customers.manage';
const MIN = 60e3;

const childSchema = z.strictObject({
  name: plainName(100),
  slug: orgSlug,
  kind: z.enum(['business', 'personal']), plan: z.string().min(1).max(40), ownerEmail: z.email().max(254),
});
const featureKey = z.string().refine((k) => Object.hasOwn(FEATURES, k), { message: 'Unknown feature.' });
const overrideSchema = z.strictObject({ featureKey, on: z.boolean().optional(),
  limit: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  reason: z.string().trim().min(3).max(300), expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  confirm: z.boolean().optional() });
const enterSchema = z.strictObject({ orgId: uuid, reason: z.string().trim().min(10).max(500),
  minutes: z.number().int().min(1).max(LIMITS.enter.maxMinutes).optional(), write: z.boolean().optional() });
const elevateSchema = z.strictObject({ reason: elevateReason });

/** Org-side audit: the integrator's own person, not platform staff. */
const orgAudit = (deps, actor, q, entry) => (deps.audit ?? NO_AUDIT).write({ outcome: 'success', actorKind: 'user',
  actorUserId: actor.principal.userId ?? null, requestId: actor.ctx.requestId ?? null, ...entry }, q);

/** A customer org of the actor's integrator (anything else is not found). */
async function readChild(q, actor, childId) {
  const child = await readOrg(q, childId);
  if (child.parentOrgId !== orgIdOf(actor)) throw new TenancyError('NOT_FOUND');
  return child;
}

/** Only an integrator has customer orgs to list, enter or adjust. */
function requireIntegrator(actor) {
  authorize(actor, PERM);
  if (actor.snapshot.org.kind !== 'integrator') throw refuse('NOT_AN_INTEGRATOR', 409, undefined, 'Only an integrator has customer orgs.');
}

/** An integrator override never touches one set by platform staff (trials, support decisions). */
async function refusePlatformOverrides(q, orgId, keys) {
  const { rows } = await q.query(`select o.feature_key from app.org_feature_overrides o where o.org_id = $1
    and o.feature_key = any($2::text[]) and exists (select 1 from app.platform_staff ps where ps.user_id = o.set_by)`, [orgId, keys]);
  if (rows.length) {
    throw refuse('SET_BY_PLATFORM', 409, { features: rows.map((r) => r.feature_key) }, 'Platform support set this; ask them to change it.');
  }
}

/** The limits compared when an integrator picks a customer's plan: a customer has no customers of its own. */
const CAPPED_LIMITS = Object.freeze(Object.values(FEATURES)
  .filter((f) => f.kind === 'limit' && f.key !== 'limit.customerOrgs').map((f) => f.key));

/** A limit as one number: null is unlimited, off is 0. */
const maxOf = (e) => (!e || e.enabled === false ? 0 : (e.limit ?? null));

/**
 * The plan's limits that are above the integrator's own (review fix: a reseller override is capped by the
 * parent, so a plan must be too, or an integrator could hand out Enterprise). Empty when the plan fits.
 * @param {import('../db/tx.js').Queryable} q
 * @param {string} planKey
 * @param {ReadonlyMap<string, { enabled: boolean, limit?: number|null }>} own  the integrator's entitlements
 */
async function limitsAboveParent(q, planKey, own) {
  const { rows } = await q.query(`select feature_key, enabled, limit_value::text as limit_value from app.plan_features
    where plan_key = $1 and feature_key = any($2::text[])`, [planKey, CAPPED_LIMITS]);
  const plan = new Map(rows.map((r) => [r.feature_key,
    { enabled: r.enabled, limit: r.limit_value === null ? null : Number(r.limit_value) }]));
  return CAPPED_LIMITS.flatMap((key) => {
    const yours = maxOf(own.get(key));
    const given = maxOf(plan.get(key));
    const above = yours !== null && (given === null || given > yours);
    return above ? [Object.freeze({ key, name: FEATURES[key].name, plan: given, yours })] : [];
  });
}

/**
 * @param {import('./common.js').PlatformDeps & { publicUrl?: string,
 *   orgKeys: { createForOrg: (q: import('../db/tx.js').Queryable, orgId: string) => Promise<unknown> },
 *   invitations?: { inviteOwner: typeof createOwnerInvitation } }} deps  sys: the capability of this module
 */
export function createIntegratorService(deps) {
  checkPlatformDeps(deps);
  checkOrgKeys(deps);
  const run = (fn) => deps.sys.system('platform-console', fn);
  const inviteOwner = deps.invitations?.inviteOwner ?? createOwnerInvitation;

  return Object.freeze({
    /** The integrator's customer orgs, with light usage. */
    async listChildren(actor) {
      requireIntegrator(actor);
      return run(async (q) => (await q.query(`select ${ORG_COLUMNS},
          (select count(*)::int from app.recorders r where r.org_id = o.id) as recorders,
          (select count(*)::int from app.cameras c where c.org_id = o.id and c.present) as cameras,
          (select count(*)::int from app.memberships m where m.org_id = o.id and m.status = 'active') as members
        from app.orgs o where o.parent_org_id = $1 order by o.name`, [orgIdOf(actor)])).rows
        .map((r) => Object.freeze({ org: toOrg(r), usage: Object.freeze({ recorders: r.recorders, cameras: r.cameras, members: r.members }) })));
    },

    /** A customer org (top-level from the platform org) and its first Owner's invitation. */
    async createChild(actor, input) {
      const body = parseInput(childSchema, input);
      authorize(actor, PERM);
      const kind = actor.snapshot.org.kind;
      if (kind !== 'integrator' && kind !== 'platform') throw refuse('NOT_AN_INTEGRATOR', 409, undefined, 'Only an integrator has customer orgs.');
      return run(async (q) => {
        await requireOrgPlan(q, body.plan);
        const parentId = kind === 'integrator' ? orgIdOf(actor) : null;
        if (parentId) {
          await requireParent(q, parentId, actor.ctx.now);
          const limits = await limitsAboveParent(q, body.plan, actor.snapshot.entitlements);
          if (limits.length) {
            throw refuse('ABOVE_PARENT', 409, { limits },
              'This plan gives more than your own plan has. Choose a smaller plan, or ask us to raise your limits.');
          }
        } else await checkLimit(q, { orgId: orgIdOf(actor), key: 'limit.customerOrgs', entitlements: actor.snapshot.entitlements });
        const org = await q.query(`insert into app.orgs (slug, name, kind, plan_key, parent_org_id, created_by)
            values ($1, $2, $3, $4, $5, $6) returning ${ORG_COLUMNS}`,
        [body.slug, body.name, body.kind, body.plan, parentId, actor.principal.userId]).then((r) => toOrg(r.rows[0]), (err) => rethrowDb(err));
        // In this transaction: without its data key an org cannot store or receive a recorder's login.
        await deps.orgKeys.createForOrg(q, org.id);
        const invitation = await inviteOwner(q, { deps, actor, org, email: body.ownerEmail });
        await orgAudit(deps, actor, q, { orgId: orgIdOf(actor), action: 'customers.create', resourceType: 'org',
          resourceId: org.id, details: { name: org.name, plan: org.planKey, invitationId: invitation.id } });
        return Object.freeze({ org, invitation });
      });
    },

    /** A reseller override on a customer org: downward from the integrator's own values only. */
    async setChildOverride(actor, childId, input) {
      const body = parseInput(overrideSchema, input);
      requireIntegrator(actor);
      checkOverrideInput(body, actor.ctx.now);
      return run(async (q) => {
        const child = await readChild(q, actor, childId);
        const writes = await overrideWrites(q, child, body, actor.ctx.now, { capLimitToParent: true });
        await refusePlatformOverrides(q, child.id, writes.map((w) => w.key));
        await writeOverrides(q, child.id, writes, body, actor.principal.userId);
        const details = { featureKey: body.featureKey, writes, reason: body.reason, expiresAt: body.expiresAt ?? null };
        await orgAudit(deps, actor, q, { orgId: orgIdOf(actor), action: 'customers.override', resourceType: 'org', resourceId: child.id, details });
        await orgAudit(deps, actor, q, { orgId: child.id, action: 'org.override', resourceType: 'org', resourceId: child.id,
          details: { ...details, by: 'integrator' } });
        return Object.freeze({ orgId: child.id, writes });
      });
    },

    /** Removes the integrator's own override on a customer org. */
    async clearChildOverride(actor, childId, key) {
      parseInput(featureKey, key);
      requireIntegrator(actor);
      return run(async (q) => {
        const child = await readChild(q, actor, childId);
        await refusePlatformOverrides(q, child.id, [key]);
        const { rowCount } = await q.query('delete from app.org_feature_overrides where org_id = $1 and feature_key = $2', [child.id, key]);
        if (rowCount === 0) throw new TenancyError('NOT_FOUND');
        await orgAudit(deps, actor, q, { orgId: orgIdOf(actor), action: 'customers.override_clear', resourceType: 'org',
          resourceId: child.id, details: { featureKey: key } });
        return Object.freeze({ orgId: child.id, featureKey: key });
      });
    },

    /** Enters a customer org: read-only unless write (a fresh sign-in). Returns { session, token }. */
    async enterChild(actor, input) {
      const body = parseInput(enterSchema, input);
      requireIntegrator(actor);
      if (actor.principal.support) throw refuse('SUPPORT_SESSION_ACTIVE', 409, undefined, 'Leave the current organisation first.');
      if (body.write && !isFreshAuth(actor.principal, actor.ctx.now)) throw fromDeny(deny('STEP_UP_REQUIRED'));
      return run(async (q) => {
        const child = await readChild(q, actor, body.orgId);
        if (child.status !== 'active') throw refuse('ORG_SUSPENDED', 403, undefined, 'This organisation is not active.');
        await notBusy(q, actor.principal.sessionId, actor.ctx.now);
        const now = actor.ctx.now;
        const { rows: [row] } = await q.query(`insert into app.support_sessions (staff_user_id, org_id, mode, reason, write_allowed,
            write_elevated_at, write_reason, auth_session_id, started_at, expires_at, via)
          values ($1, $2, 'enter', $3, $4, case when $4 then $6::timestamptz end, case when $4 then $3 end, $5, $6::timestamptz,
            $7::timestamptz, 'integrator') returning ${RETURNING}`,
        [actor.principal.userId, child.id, body.reason, body.write === true, actor.principal.sessionId, new Date(now).toISOString(),
          new Date(now + (body.minutes ?? LIMITS.enter.defaultMinutes) * MIN).toISOString()]);
        const token = await relink(q, { authSessionId: actor.principal.sessionId, userId: actor.principal.userId,
          supportSessionId: row.id, orgId: child.id, now });
        const details = { via: 'integrator', parentOrgId: orgIdOf(actor), reason: body.reason, write: body.write === true };
        await orgAudit(deps, actor, q, { orgId: child.id, action: 'support.session.start', supportSessionId: row.id,
          resourceType: 'support_session', resourceId: row.id, details });
        await orgAudit(deps, actor, q, { orgId: orgIdOf(actor), action: 'customers.enter', resourceType: 'org', resourceId: child.id,
          supportSessionId: row.id, details });
        await notifyOwners(q, deps, { org: child, staffUserId: actor.principal.userId, reason: body.reason, now,
          from: actor.snapshot.org.name ?? 'your installer' });
        return Object.freeze({ session: toView(row), token });
      });
    },

    /**
     * Write access in the person's own integrator session: a fresh sign-in and a reason. Asked from inside the
     * customer org (the banner), so the rights are read in the parent, not from the request's snapshot: the
     * person must still hold customers.manage in the integrator that owns the org.
     */
    async elevateChild(actor, sessionId, input) {
      const body = parseInput(elevateSchema, input);
      if (!isFreshAuth(actor.principal, actor.ctx.now)) throw fromDeny(deny('STEP_UP_REQUIRED'));
      return run(async (q) => {
        const row = await liveRow(q, sessionId, actor.ctx.now);
        if (!row || row.via !== 'integrator' || row.staff_user_id !== actor.principal.userId) throw new TenancyError('NOT_FOUND');
        const child = await readOrg(q, row.org_id);
        const perms = child.parentOrgId ? await parentRights(q, child.parentOrgId, row.staff_user_id, actor.ctx.now) : null;
        if (!perms?.has(PERM)) throw new TenancyError('NOT_FOUND');
        const { rows: [next] } = await q.query(`update app.support_sessions set write_allowed = true, write_elevated_at = $2::timestamptz,
          write_reason = $3 where id = $1 returning ${RETURNING}`, [row.id, new Date(actor.ctx.now).toISOString(), body.reason]);
        await orgAudit(deps, actor, q, { orgId: row.org_id, action: 'support.session.elevate', supportSessionId: row.id,
          resourceType: 'support_session', resourceId: row.id, details: { via: 'integrator', reason: body.reason } });
        return toView(next);
      });
    },

    /** Leaves the person's own integrator session; returns the new cookie token. */
    async leave(actor, sessionId) {
      return run(async (q) => {
        const row = await liveRow(q, sessionId, actor.ctx.now);
        if (!row || row.via !== 'integrator' || row.staff_user_id !== actor.principal.userId) throw new TenancyError('NOT_FOUND');
        const ended = await finish(q, row, 'ended', actor.ctx.now);
        const token = await relink(q, { authSessionId: row.auth_session_id, userId: row.staff_user_id, supportSessionId: null,
          orgId: null, now: actor.ctx.now });
        await (deps.audit ?? NO_AUDIT).write({ orgId: row.org_id, action: 'support.session.end', outcome: 'success', actorKind: 'user',
          actorUserId: row.staff_user_id, supportSessionId: row.id, resourceType: 'support_session', resourceId: row.id,
          details: { via: 'integrator', endedReason: 'ended' } }, q);
        return Object.freeze({ session: toView(ended), token });
      });
    },
  });
}
