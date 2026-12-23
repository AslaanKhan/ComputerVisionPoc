// T4.4: the platform orgs service (spec §11.7 "Orgs", §12 platform routes): list and search, one org with
// its usage, create (with an invitation for its first Owner), and change plan, status or parent.
//
// Scope: staff see only the orgs their org scope covers (common.requirePlatform), and an org outside it is
// NOT_FOUND. An org made from the console is top-level unless a parent integrator is given; only staff whose
// scope is every org may create or move a top-level org. The platform org itself is not changed here.
// Deleting an org (platform.orgs.delete, the 30-day grace) is a separate task.

import { z } from 'zod';
import { plainName } from '../identity/names.js';
import { readSnapshot } from '../policy/snapshot.js';
import { checkLimit, limitOf } from '../tenancy/limits.js';
import { parseInput, rethrowDb } from '../tenancy/errors.js';
import { uuid } from '../tenancy/validate.js';
import { ORG_COLUMNS, checkOrgKeys, checkPlatformDeps, orgSlug, scopeSql, platformAudit, readOrg, refuse, requirePlatform, toOrg } from './common.js';
import { createOwnerInvitation } from './owner-invitation.js';
import { listOrgMembers } from './org-members.js';

const MAX_PAGE = 200;
const DEFAULT_PAGE = 50;
/** Orgs made here never get the platform's own plan. */
const INTERNAL_PLAN = 'internal';

const listSchema = z.strictObject({
  q: z.string().trim().max(100).optional(),
  kind: z.enum(['platform', 'personal', 'business', 'integrator']).optional(),
  plan: z.string().min(1).max(40).optional(),
  status: z.enum(['active', 'suspended', 'pending_deletion']).optional(),
  parentId: uuid.optional(),
  limit: z.number().int().min(1).max(MAX_PAGE).optional(),
  cursor: uuid.optional(),
});
const createSchema = z.strictObject({
  name: plainName(100),
  slug: orgSlug,
  kind: z.enum(['personal', 'business', 'integrator']),
  plan: z.string().min(1).max(40),
  parentId: uuid.nullable().optional(),
  ownerEmail: z.email().max(254),
});
const updateSchema = z.strictObject({
  plan: z.string().min(1).max(40).optional(),
  status: z.enum(['active', 'suspended']).optional(),
  parentId: uuid.nullable().optional(),
  reason: z.string().trim().min(3).max(300).optional(),
}).refine((v) => v.plan !== undefined || v.status !== undefined || v.parentId !== undefined,
  { message: 'Nothing to change.' });

/** What an org uses, against the limits of its plan. Counted as nvr_system (personal views included). */
const USAGE_SQL = `select
  (select count(*) from app.recorders where org_id = $1) as recorders,
  (select count(*) from app.cameras where org_id = $1 and present) as cameras,
  (select count(*) from app.memberships where org_id = $1 and status = 'active') as members,
  (select count(*) from app.invitations where org_id = $1 and accepted_at is null and revoked_at is null
     and expires_at > now()) as invitations,
  (select count(*) from app.views where org_id = $1) as views,
  (select count(*) from app.share_links where org_id = $1 and revoked_at is null and valid_until > now()
     and (max_uses is null or use_count < max_uses)) as guest_links,
  (select count(*) from app.api_keys where org_id = $1 and revoked_at is null
     and (expires_at is null or expires_at > now())) as api_keys,
  (select count(*) from app.orgs where parent_org_id = $1 and status <> 'pending_deletion') as customer_orgs`;
const USAGE_LIMITS = Object.freeze([['recorders', 'limit.recorders'], ['cameras', 'limit.cameras'],
  ['members', 'limit.members'], ['views', 'limit.views'], ['guestLinks', 'limit.guestLinks'],
  ['apiKeys', 'limit.apiKeys'], ['customerOrgs', 'limit.customerOrgs']]);

function listQuery(staff, filter) {
  const params = [];
  const where = [scopeSql(staff, params, 'o.id', 'o.parent_org_id')];
  const add = (sql, value) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };
  if (filter.q) {
    params.push(`%${filter.q.replace(/[\\%_]/g, '\\$&')}%`);
    where.push(`(o.name ilike $${params.length} or o.slug::text ilike $${params.length})`);
  }
  if (filter.kind) add('o.kind = ?', filter.kind);
  if (filter.plan) add('o.plan_key = ?', filter.plan);
  if (filter.status) add('o.status = ?', filter.status);
  if (filter.parentId) add('o.parent_org_id = ?', filter.parentId);
  if (filter.cursor) add('o.id > ?', filter.cursor);
  params.push((filter.limit ?? DEFAULT_PAGE) + 1);
  const sql = `select ${ORG_COLUMNS.split(',').map((c) => `o.${c.trim()}`).join(', ')}, p.name as parent_name,
      (select count(*) from app.recorders r where r.org_id = o.id) as recorders,
      (select count(*) from app.cameras c where c.org_id = o.id and c.present) as cameras,
      (select count(*) from app.memberships m where m.org_id = o.id and m.status = 'active') as members,
      (select count(*) from app.orgs k where k.parent_org_id = o.id) as customer_orgs
    from app.orgs o left join app.orgs p on p.id = o.parent_org_id
    where ${where.join(' and ')} order by o.id limit $${params.length}`;
  return { sql, params };
}

function toListItem(r) {
  return Object.freeze({ ...toOrg(r), parentName: r.parent_name ?? null, usage: Object.freeze({
    recorders: Number(r.recorders), cameras: Number(r.cameras), members: Number(r.members),
    customerOrgs: Number(r.customer_orgs) }) });
}

export async function usageOf(q, org, now) {
  const { rows: [counts] } = await q.query(USAGE_SQL, [org.id]);
  const { snapshot } = await readSnapshot(q, { orgId: org.id, userId: null, now });
  const used = { recorders: counts.recorders, cameras: counts.cameras,
    members: Number(counts.members) + Number(counts.invitations), views: counts.views,
    guestLinks: counts.guest_links, apiKeys: counts.api_keys, customerOrgs: counts.customer_orgs };
  return Object.freeze(Object.fromEntries(USAGE_LIMITS.map(([name, key]) => [name,
    Object.freeze({ used: Number(used[name]), limit: limitOf(snapshot.entitlements, key) })])));
}

/** A plan an org made here may have: it exists, and it is not the platform's own. */
export async function requireOrgPlan(q, planKey) {
  if (planKey === INTERNAL_PLAN) throw refuse('VALIDATION', 400, { issues: [{ path: 'plan', message: 'This plan is the platform\'s own.' }] });
  const { rows } = await q.query('select key from app.plans where key = $1', [planKey]);
  if (!rows[0]) throw refuse('VALIDATION', 400, { issues: [{ path: 'plan', message: 'Unknown plan.' }] });
}

/** A parent must be a top-level integrator with room for one more customer org. */
export async function requireParent(q, parentId, now) {
  const parent = await readOrg(q, parentId, { lock: true });
  if (parent.kind !== 'integrator' || parent.parentOrgId !== null) {
    throw refuse('VALIDATION', 400, { issues: [{ path: 'parentId', message: 'Only an integrator can have customer orgs.' }] });
  }
  const { snapshot } = await readSnapshot(q, { orgId: parent.id, userId: null, now });
  await checkLimit(q, { orgId: parent.id, key: 'limit.customerOrgs', entitlements: snapshot.entitlements });
  return parent;
}

/**
 * @param {import('./common.js').PlatformDeps & { publicUrl?: string,
 *   orgKeys: { createForOrg: (q: import('../db/tx.js').Queryable, orgId: string) => Promise<unknown> },
 *   invitations?: { inviteOwner: typeof createOwnerInvitation } }} deps
 *   invitations: the identity lane's invitations service once it exists; until then a stub writes the row.
 */
export function createOrgsService(deps) {
  checkPlatformDeps(deps);
  checkOrgKeys(deps);
  const run = (fn) => deps.sys.system('platform-console', fn);
  const inviteOwner = deps.invitations?.inviteOwner ?? createOwnerInvitation;

  return Object.freeze({
    /** Orgs in the staff member's scope, searched and filtered, with light usage. Keyset-paged by id. */
    async list(actor, input = {}) {
      const filter = parseInput(listSchema, input);
      requirePlatform(actor, 'platform.orgs.read');
      return run(async (q) => {
        const { sql, params } = listQuery(actor.principal.staff, filter);
        const rows = (await q.query(sql, params)).rows;
        const page = rows.slice(0, filter.limit ?? DEFAULT_PAGE).map(toListItem);
        return Object.freeze({ items: Object.freeze(page),
          nextCursor: rows.length > page.length ? page[page.length - 1].id : null });
      });
    },

    /** One org with its usage against its limits. */
    async get(actor, orgId) {
      return run(async (q) => {
        const org = await readOrg(q, orgId);
        requirePlatform(actor, 'platform.orgs.read', org);
        return Object.freeze({ ...org, usage: await usageOf(q, org, actor.ctx.now) });
      });
    },

    /**
     * The org's people, for "View as…" to pick from (staff left out). Listing needs platform.orgs.read on the
     * org, which every role holding platform.impersonate also holds; the impersonation itself is checked when
     * it starts. An org outside the staff member's scope is not found.
     */
    async members(actor, orgId, input = {}) {
      return run(async (q) => {
        const org = await readOrg(q, orgId);
        requirePlatform(actor, 'platform.orgs.read', org);
        return listOrgMembers(q, org.id, input);
      });
    },

    /** A new org and an invitation for its first Owner (the link is returned, to be shown to the staff member). */
    async create(actor, input) {
      const body = parseInput(createSchema, input);
      if (body.kind === 'integrator' && body.parentId) {
        throw refuse('VALIDATION', 400, { issues: [{ path: 'parentId', message: 'An integrator is always top-level.' }] });
      }
      return run(async (q) => {
        const parentId = body.parentId ?? null;
        requireLanding(actor, { id: '(new)', parentOrgId: parentId });
        await requireOrgPlan(q, body.plan);
        if (parentId) await requireParent(q, parentId, actor.ctx.now);
        const org = await q.query(`insert into app.orgs (slug, name, kind, plan_key, parent_org_id, created_by)
            values ($1, $2, $3, $4, $5, $6) returning ${ORG_COLUMNS}`,
        [body.slug, body.name, body.kind, body.plan, parentId, actor.principal.userId])
          .then((r) => toOrg(r.rows[0]), (err) => rethrowDb(err));
        // In this transaction: without its data key an org cannot store or receive a recorder's login.
        await deps.orgKeys.createForOrg(q, org.id);
        const invitation = await inviteOwner(q, { deps, actor, org, email: body.ownerEmail });
        await platformAudit(deps, actor, q, { orgId: org.id, action: 'platform.org.create', resourceType: 'org',
          resourceId: org.id, details: { kind: org.kind, plan: org.planKey, parentOrgId: parentId,
            invitationId: invitation.id } });
        return Object.freeze({ org, invitation });
      });
    },

    /** Plan, status (suspend or restore) and parent. Needs platform.orgs.manage (with step-up). */
    async update(actor, orgId, input) {
      const body = parseInput(updateSchema, input);
      return run(async (q) => {
        const org = await readOrg(q, orgId, { lock: true });
        requirePlatform(actor, 'platform.orgs.manage', org);
        checkChangeable(org, body);
        if (body.plan !== undefined) await requireOrgPlan(q, body.plan);
        const parentChanges = body.parentId !== undefined && body.parentId !== org.parentOrgId;
        if (parentChanges) await checkMove(q, actor, org, body.parentId ?? null);
        const { rows } = await q.query(`update app.orgs set plan_key = coalesce($2, plan_key),
            status = coalesce($3, status), parent_org_id = case when $4 then $5::uuid else parent_org_id end,
            policy_version = policy_version + case when $4 then 1 else 0 end
          where id = $1 returning ${ORG_COLUMNS}`,
        [org.id, body.plan ?? null, body.status ?? null, parentChanges, body.parentId ?? null]);
        const next = toOrg(rows[0]);
        await platformAudit(deps, actor, q, { orgId: org.id, action: 'platform.org.update', resourceType: 'org',
          resourceId: org.id, details: { reason: body.reason ?? null, changes: changesOf(org, next) } });
        return next;
      });
    },
  });
}

/** The platform org, and an org being deleted, are not changed here. */
function checkChangeable(org, body) {
  if (org.kind === 'platform') throw refuse('VALIDATION', 400, undefined, 'The platform organisation cannot be changed here.');
  if (org.status === 'pending_deletion') throw refuse('VALIDATION', 400, undefined, 'This organisation is being deleted.');
  if (body.parentId && org.kind !== 'personal' && org.kind !== 'business') {
    throw refuse('VALIDATION', 400, { issues: [{ path: 'parentId', message: 'Only a personal or business org can move under an integrator.' }] });
  }
}

/**
 * The staff member's scope must cover the org where it lands: under a parent, that parent with its customers;
 * at the top level, every org (a list scope cannot hold an org nobody listed yet).
 */
function requireLanding(actor, org) {
  if (org.parentOrgId) return requirePlatform(actor, 'platform.orgs.manage', org);
  requirePlatform(actor, 'platform.orgs.manage');
  if (actor.principal.staff?.orgScope !== 'all') {
    throw refuse('PERMISSION_DENIED', 403, undefined, 'Only staff who cover every org can place an org at the top level.');
  }
}

/** Moving needs scope over the org where it lands too; a new parent must have room. */
async function checkMove(q, actor, org, parentId) {
  requireLanding(actor, { id: org.id, parentOrgId: parentId });
  if (parentId) await requireParent(q, parentId, actor.ctx.now);
}

function changesOf(before, after) {
  const pairs = [['plan', before.planKey, after.planKey], ['status', before.status, after.status],
    ['parentOrgId', before.parentOrgId, after.parentOrgId]];
  return Object.fromEntries(pairs.filter(([, a, b]) => a !== b).map(([k, from, to]) => [k, { from, to }]));
}
