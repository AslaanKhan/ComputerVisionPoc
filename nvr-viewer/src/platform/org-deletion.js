// Org deletion (spec §7.2 platform.orgs.delete, §3.10 crypto-shredding). Decision 2026-12-22:
// - schedule(): status 'pending_deletion' with a 30-day grace. Its people are blocked at once (can() allows
//   only an active org); staff may still enter it, and may restore it during the grace. Owners and the Super
//   Admins are emailed. An integrator that still has customer orgs is refused. The platform org can never be
//   deleted; protected orgs (deps.protectedSlugs, e.g. our own) need confirmProtected as well.
// - purgeDue(): the job. After the grace, deletes every row of the org, then the org itself, which deletes
//   its org_keys rows (ON DELETE CASCADE): crypto-shredding, so encrypted values left in backups can never be
//   read again. deps.forgetKeys(orgId) then drops the in-memory DEK (the cache's 10-minute expiry bounds it
//   otherwise). Audit rows are kept (no foreign key; the retention job removes them in time).

import { z } from 'zod';
import { parseInput } from '../tenancy/errors.js';
import { NO_AUDIT, checkPlatformDeps, notify, platformAudit, readOrg, refuse, requirePlatform } from './common.js';

export const GRACE_MS = 30 * 86400e3;
const DEFAULT_PROTECTED = Object.freeze(['moreyeahs']);

const scheduleSchema = z.strictObject({ confirmSlug: z.string().min(1).max(40), reason: z.string().trim().min(3).max(300),
  confirmProtected: z.boolean().optional() });
const restoreSchema = z.strictObject({ reason: z.string().trim().min(3).max(300) });

/**
 * The org's rows, in an order the foreign keys allow (what is not listed goes by ON DELETE CASCADE:
 * cameras, bookmarks, settings history, group members, role permissions, overrides, usage, org_keys).
 */
const PURGE = Object.freeze([
  'update app.sessions set support_session_id = null where support_session_id in (select id from app.support_sessions where org_id = $1)',
  'update app.sessions set active_org_id = null where active_org_id = $1',
  'delete from app.support_sessions where org_id = $1',
  'delete from app.approval_requests where org_id = $1',
  'delete from app.share_links where org_id = $1',
  'delete from app.api_keys where org_id = $1',
  'delete from app.invitations where org_id = $1',
  'delete from app.evidence_packs where org_id = $1',
  'delete from app.clips where org_id = $1',
  'delete from app.views where org_id = $1',
  'delete from app.tours where org_id = $1',
  'delete from app.grants where org_id = $1',
  'delete from app.groups where org_id = $1',
  'delete from app.memberships where org_id = $1',
  'delete from app.recorders where org_id = $1',
  'delete from app.sites where org_id = $1',
  'delete from app.org_list_versions where org_id = $1',
  'delete from app.roles where org_id = $1',
  'delete from app.orgs where id = $1',
]);

/** The org's Owners and every active Super Admin. */
async function toldAboutDeletion(q, orgId) {
  const { rows } = await q.query(`select distinct u.email::text as email from app.users u where u.status = 'active' and (
      exists (select 1 from app.memberships m join app.roles r on r.id = m.role_id where m.user_id = u.id
        and m.org_id = $1 and m.status = 'active' and r.key = 'owner' and r.org_id is null)
      or exists (select 1 from app.platform_staff ps join app.roles r on r.id = ps.platform_role_id
        where ps.user_id = u.id and ps.revoked_at is null and r.key = 'super_admin'))
    order by 1`, [orgId]);
  return rows.map((r) => r.email);
}

const day = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * @param {import('./common.js').PlatformDeps & { protectedSlugs?: readonly string[],
 *   forgetKeys?: (orgId: string) => void }} deps
 *   protectedSlugs: orgs that need confirmProtected (default: moreyeahs); forgetKeys: drops a purged org's DEK
 */
export function createOrgDeletion(deps) {
  checkPlatformDeps(deps);
  const run = (fn) => deps.sys.system('platform-console', fn);
  const protectedSlugs = new Set(deps.protectedSlugs ?? DEFAULT_PROTECTED);

  return Object.freeze({
    /** Starts the 30-day grace. Needs platform.orgs.delete (with step-up) over the org. */
    async schedule(actor, orgId, input) {
      const body = parseInput(scheduleSchema, input);
      return run(async (q) => {
        const org = await readOrg(q, orgId, { lock: true });
        requirePlatform(actor, 'platform.orgs.delete', org);
        if (org.kind === 'platform') throw refuse('PROTECTED_ORG', 403, undefined, 'The platform organisation cannot be deleted.');
        if (protectedSlugs.has(org.slug) && body.confirmProtected !== true) {
          throw refuse('CONFIRMATION_REQUIRED', 409, { protected: true }, 'This organisation is protected. Confirm again to delete it.');
        }
        if (body.confirmSlug !== org.slug) throw refuse('VALIDATION', 400, { issues: [{ path: 'confirmSlug', message: 'Type the org\'s slug to confirm.' }] });
        if (org.status === 'pending_deletion') throw refuse('ALREADY_PENDING', 409, undefined, 'This organisation is already being deleted.');
        const { rows } = await q.query('select count(*)::int as n from app.orgs where parent_org_id = $1', [org.id]);
        if (rows[0].n > 0) throw refuse('HAS_CUSTOMERS', 409, { customerOrgs: rows[0].n }, 'Move or delete its customer orgs first.');
        const due = actor.ctx.now + GRACE_MS;
        await q.query(`update app.orgs set status = 'pending_deletion', deletion_due_at = $2::timestamptz where id = $1`,
          [org.id, new Date(due).toISOString()]);
        for (const to of await toldAboutDeletion(q, org.id)) {
          await notify(deps, q, { to, template: 'org_deletion_scheduled', params: { orgName: org.name, dueDate: day(due), reason: body.reason } });
        }
        await platformAudit(deps, actor, q, { orgId: org.id, action: 'platform.org.delete', resourceType: 'org', resourceId: org.id,
          details: { reason: body.reason, dueAt: new Date(due).toISOString(), previousStatus: org.status } });
        return Object.freeze({ ...org, status: 'pending_deletion', deletionDueAt: new Date(due).toISOString() });
      });
    },

    /** Ends the grace: the org is active again. Needs platform.orgs.manage over it. */
    async restore(actor, orgId, input) {
      const body = parseInput(restoreSchema, input);
      return run(async (q) => {
        const org = await readOrg(q, orgId, { lock: true });
        requirePlatform(actor, 'platform.orgs.manage', org);
        if (org.status !== 'pending_deletion') throw refuse('NOT_PENDING', 409, undefined, 'This organisation is not being deleted.');
        await q.query(`update app.orgs set status = 'active', deletion_due_at = null where id = $1`, [org.id]);
        for (const to of await toldAboutDeletion(q, org.id)) {
          await notify(deps, q, { to, template: 'org_restored', params: { orgName: org.name } });
        }
        await platformAudit(deps, actor, q, { orgId: org.id, action: 'platform.org.restore', resourceType: 'org', resourceId: org.id,
          details: { reason: body.reason } });
        return Object.freeze({ ...org, status: 'active', deletionDueAt: null });
      });
    },

    /** The job: erases every org whose grace has ended, one transaction each. Returns the purged ids. */
    async purgeDue(now) {
      const due = await run(async (q) => (await q.query(`select id from app.orgs where status = 'pending_deletion'
        and kind <> 'platform' and deletion_due_at <= $1::timestamptz order by deletion_due_at`, [new Date(now).toISOString()])).rows);
      const purged = [];
      for (const { id } of due) {
        const done = await run(async (q) => purgeOne(q, deps, id, now));
        if (!done) continue;
        deps.forgetKeys?.(id);
        purged.push(id);
      }
      return Object.freeze(purged);
    },
  });
}

/** Erases one org if it is still due and has no customer orgs; false otherwise (left for a later run). */
async function purgeOne(q, deps, orgId, now) {
  const { rows: [org] } = await q.query(`select id, slug, name from app.orgs where id = $1 and status = 'pending_deletion'
    and kind <> 'platform' and deletion_due_at <= $2::timestamptz
    and not exists (select 1 from app.orgs c where c.parent_org_id = app.orgs.id) for update`, [orgId, new Date(now).toISOString()]);
  if (!org) return false;
  for (const sql of PURGE) await q.query(sql, [orgId]);
  await (deps.audit ?? NO_AUDIT).write({ orgId, action: 'platform.org.purge', outcome: 'success', actorKind: 'system',
    actorUserId: null, platformVisible: true, resourceType: 'org', resourceId: orgId,
    details: { slug: org.slug, name: org.name, keysShredded: true } }, q);
  return true;
}
