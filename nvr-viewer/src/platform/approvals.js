// T5.5: "Support access needs our approval" (spec §11.4). When an org has turned on
// security.supportApprovalRequired and its plan includes the feature support.approvalRequired, a staff
// member's enter or view-as attempt creates a pending approval request (24 hours) instead of a session, and
// emails the org's Owners and everyone with support.approve. The org approves (valid 1 hour, for that staff
// member, mode, target, length and write flag) or denies. The approved request becomes `used` when the
// session starts with it. Break-glass (break-glass.js) is the only way past a required approval without one.
//
// Two halves: the gate that support-sessions.js calls inside the platform transaction, and the org's own
// service (approve, deny, list), which runs as the org member in a tenant transaction.

import { z } from 'zod';
import { readSnapshot } from '../policy/snapshot.js';
import { pageLink } from '../identity/email/links.js';
import { audited, authorize, checkDeps, notFound, orgIdOf, runInOrg } from '../tenancy/actor.js';
import { parseInput } from '../tenancy/errors.js';
import { UUID, notify, platformAudit, refuse } from './common.js';
import { LIMITS } from './support-sessions.js';

export const PENDING_MS = 24 * 3600e3;
export const APPROVED_MS = 3600e3;
const FEATURE = 'support.approvalRequired';
/** The org's page that lists support requests (the approval email links to it). */
const REVIEW_PAGE = 'settings/security';

const iso = (ms) => new Date(ms).toISOString();
const isoOf = (v) => (v instanceof Date ? v.toISOString() : v ?? null);

function toView(r) {
  return Object.freeze({ id: r.id, orgId: r.org_id, kind: r.kind, requestedBy: r.requested_by,
    requesterName: r.requester_name ?? null, payload: Object.freeze({ ...r.payload }), status: r.status,
    decidedBy: r.decided_by ?? null, decidedAt: isoOf(r.decided_at), decisionNote: r.decision_note ?? null,
    expiresAt: isoOf(r.expires_at), createdAt: isoOf(r.created_at) });
}

/**
 * Does the org require approval for support access now? Its setting, and its entitlement to the feature.
 * @param {import('../db/tx.js').Queryable} q
 * @param {import('./common.js').OrgRow} org
 * @param {number} now
 */
export async function approvalRequired(q, org, now) {
  if (org.security?.supportApprovalRequired !== true) return false;
  const { snapshot } = await readSnapshot(q, { orgId: org.id, userId: null, now });
  return snapshot.entitlements.get(FEATURE)?.enabled === true;
}

/** What an approval covers, from a support session request. */
const payloadOf = (body) => ({ mode: body.mode, targetUserId: body.targetUserId ?? null, reason: body.reason,
  minutes: body.minutes ?? LIMITS[body.mode].defaultMinutes, write: body.write === true });

function covers(payload, wanted) {
  return payload.mode === wanted.mode && (payload.targetUserId ?? null) === wanted.targetUserId
    && payload.write === wanted.write && wanted.minutes <= payload.minutes;
}

/** Spends an approved request of this staff member that covers the request, or refuses. */
async function useApproval(q, { org, staffUserId, id, wanted, now }) {
  const { rows: [r] } = await q.query(`select id, payload from app.approval_requests where id = $1 and org_id = $2
    and requested_by = $3 and kind = 'support_access' and status = 'approved' and expires_at > $4::timestamptz for update`,
  [id, org.id, staffUserId, iso(now)]);
  if (!r || !covers(r.payload, wanted)) {
    throw refuse('APPROVAL_INVALID', 409, undefined, 'This approval is not valid for this request (used, expired or different).');
  }
  await q.query(`update app.approval_requests set status = 'used' where id = $1`, [r.id]);
  return r.id;
}

/** The org members who may approve: Owners and anyone whose role holds support.approve. */
async function approverEmails(q, orgId) {
  const { rows } = await q.query(`select distinct u.email::text as email from app.memberships m
      join app.users u on u.id = m.user_id join app.roles r on r.id = m.role_id
    where m.org_id = $1 and m.status = 'active' and u.status = 'active'
      and ((r.key = 'owner' and r.org_id is null)
        or exists (select 1 from app.role_permissions rp where rp.role_id = r.id and rp.permission = 'support.approve'))
    order by 1`, [orgId]);
  return rows.map((r) => r.email);
}

/** A pending request (or the same one already pending), and the approvers' emails. */
async function requestApproval(q, deps, { actor, org, wanted }) {
  const now = actor.ctx.now;
  const staffUserId = actor.principal.userId;
  const { rows: [same] } = await q.query(`select id, expires_at from app.approval_requests where org_id = $1
    and requested_by = $2 and status = 'pending' and expires_at > $3::timestamptz and payload @> $4::jsonb`,
  [org.id, staffUserId, iso(now), JSON.stringify({ mode: wanted.mode, targetUserId: wanted.targetUserId, write: wanted.write,
    minutes: wanted.minutes })]);
  if (same) return Object.freeze({ approvalRequestId: same.id, expiresAt: isoOf(same.expires_at), existing: true });
  const { rows: [r] } = await q.query(`insert into app.approval_requests (org_id, kind, requested_by, payload, expires_at, created_at)
    values ($1, 'support_access', $2, $3, $4::timestamptz, $5::timestamptz) returning id`,
  [org.id, staffUserId, JSON.stringify(wanted), iso(now + PENDING_MS), iso(now)]);
  if (deps.publicUrl) {
    const requester = (await q.query('select display_name from app.users where id = $1', [staffUserId])).rows[0]?.display_name;
    const action = wanted.mode === 'enter' ? 'enter your organisation' : 'view the app as one of your people';
    for (const to of await approverEmails(q, org.id)) {
      await notify(deps, q, { to, template: 'approval_request', params: { link: pageLink(deps.publicUrl, REVIEW_PAGE),
        orgName: org.name, requester: requester ?? 'Platform support', action } });
    }
  }
  await platformAudit(deps, actor, q, { orgId: org.id, action: 'support.approval.request', resourceType: 'approval_request',
    resourceId: r.id, details: { mode: wanted.mode, targetUserId: wanted.targetUserId, minutes: wanted.minutes, write: wanted.write } });
  return Object.freeze({ approvalRequestId: r.id, expiresAt: iso(now + PENDING_MS), existing: false });
}

/**
 * The gate support-sessions.js calls before a session starts (deps.gate there).
 * @param {import('./common.js').PlatformDeps & { publicUrl?: string,
 *   breakGlass?: (q: import('../db/tx.js').Queryable, input: object) => Promise<void> }} deps
 *   breakGlass: break-glass.js's check; without it, break-glass is refused.
 */
export function createSupportGate(deps) {
  return async function gate(q, { actor, org, body }) {
    const required = await approvalRequired(q, org, actor.ctx.now);
    if (body.breakGlass) {
      if (!required) throw refuse('VALIDATION', 400, { issues: [{ path: 'breakGlass', message: 'This org does not require approval.' }] });
      if (!deps.breakGlass) throw refuse('PERMISSION_DENIED', 403);
      await deps.breakGlass(q, { actor, org, body });
      return { breakGlass: true };
    }
    if (!required) return {};
    const wanted = payloadOf(body);
    if (body.approvalRequestId) {
      return { approvalRequestId: await useApproval(q, { org, staffUserId: actor.principal.userId,
        id: body.approvalRequestId, wanted, now: actor.ctx.now }) };
    }
    return { pending: await requestApproval(q, deps, { actor, org, wanted }) };
  };
}

/**
 * Ends approval requests past their time (the job). Platform side: deps.sys of this module.
 * @param {{ sys: import('../db/tx.js').SystemDb }} deps
 */
export function expireApprovals(deps, now) {
  return deps.sys.system('platform-console', async (q) => (await q.query(`update app.approval_requests set status = 'expired'
    where status in ('pending', 'approved') and expires_at <= $1::timestamptz`, [iso(now)])).rowCount);
}

const decideSchema = z.strictObject({ note: z.string().trim().max(500).optional() });
const listSchema = z.strictObject({ status: z.enum(['pending', 'approved', 'denied', 'expired', 'cancelled', 'used']).optional() });

/**
 * The org's side: list, approve, deny. Needs support.approve in the org (Owners hold it).
 * @param {import('../tenancy/actor.js').Deps} deps
 */
export function createOrgApprovals(deps) {
  checkDeps(deps);
  const decide = (status) => async (actor, id, input = {}) => {
    const body = parseInput(decideSchema, input);
    authorize(actor, 'support.approve');
    if (typeof id !== 'string' || !UUID.test(id)) throw notFound();
    return runInOrg(deps, actor, { write: true }, async (q) => {
      const now = actor.ctx.now;
      const { rows: [r] } = await q.query(`update app.approval_requests set status = $3, decided_by = $4,
          decided_at = $5::timestamptz, decision_note = $6,
          expires_at = case when $3 = 'approved' then $5::timestamptz + interval '1 hour' else expires_at end
        where id = $1 and org_id = $2 and status = 'pending' and expires_at > $5::timestamptz returning *`,
      [id, orgIdOf(actor), status, actor.principal.userId, iso(now), body.note ?? null]);
      if (!r) throw notFound();
      await audited(deps, actor, q, { action: `support.approval.${status === 'approved' ? 'approve' : 'deny'}`,
        resourceType: 'approval_request', resourceId: r.id, details: { note: body.note ?? null } });
      return toView(r);
    });
  };
  return Object.freeze({
    async list(actor, input = {}) {
      const filter = parseInput(listSchema, input);
      authorize(actor, 'support.approve');
      return runInOrg(deps, actor, { write: false }, async (q) => (await q.query(`select a.*,
          (select display_name from app.users u where u.id = a.requested_by) as requester_name
        from app.approval_requests a where a.org_id = $1 and ($2::text is null or a.status = $2)
        order by a.created_at desc limit 200`, [orgIdOf(actor), filter.status ?? null])).rows.map(toView));
    },
    approve: decide('approved'),
    deny: decide('denied'),
  });
}
