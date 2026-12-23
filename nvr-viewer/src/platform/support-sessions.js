// T5.2 + T5.3: support sessions (spec §11.2, §11.3). A staff member "enters" an org as themselves (the rights
// of their platform role when entering), or "views as" one of its members (that member's rights). Both are
// read-only until elevated with step-up; impersonation never gets sensitive permissions (can() masks them).
//
// Starting or ending one links it to the staff member's auth session and rotates that session's token in the
// same transaction (fixation defence, V3.2.1): the caller sets the returned token as the new cookie. The
// request principal then carries `support` (readSupport), and the snapshot is read for snapshotUserOf()
// (src/policy/rights.js): the target while impersonating, else the staff member.
//
// At start the org's Owners get support_access (notifyOwners, T5.4); the org ends a session in org-support.js.
// The approval gate (approvals.js) and break-glass (break-glass.js) plug into start().

import { z } from 'zod';
import { hashToken, newToken } from '../identity/sessions.js';
import { checkFeature } from '../policy/can.js';
import { frozenSet } from '../policy/frozen.js';
import { getPermission } from '../policy/permissions.js';
import { readSnapshot } from '../policy/snapshot.js';
import { parseInput } from '../tenancy/errors.js';
import { uuid } from '../tenancy/validate.js';
import { NO_AUDIT, checkPlatformDeps, notify, platformAudit, readOrg, refuse, requirePlatform, scopeSql } from './common.js';

export const LIMITS = Object.freeze({
  enter: Object.freeze({ defaultMinutes: 60, maxMinutes: 240 }),
  impersonate: Object.freeze({ defaultMinutes: 30, maxMinutes: 120 }),
});
const ENTER_PERM = Object.freeze({ enter: 'platform.orgs.enter', impersonate: 'platform.impersonate' });
const WRITE_PERM = Object.freeze({ enter: 'platform.orgs.enter.write', impersonate: 'platform.impersonate.write' });
const MIN = 60e3;

const reason = z.string().trim().min(10).max(500);
export const startSchema = z.strictObject({
  orgId: uuid, mode: z.enum(['enter', 'impersonate']), targetUserId: uuid.optional(), reason,
  ticketRef: z.string().trim().min(1).max(80).optional(), minutes: z.number().int().min(1).optional(),
  write: z.boolean().optional(), approvalRequestId: uuid.optional(), breakGlass: z.boolean().optional(),
}).superRefine((v, ctx) => {
  if (v.mode === 'impersonate' && !v.targetUserId) ctx.addIssue({ code: 'custom', path: ['targetUserId'], message: 'Choose the person to view as.' });
  if (v.mode === 'enter' && v.targetUserId) ctx.addIssue({ code: 'custom', path: ['targetUserId'], message: 'Only for "view as".' });
  if (v.minutes > LIMITS[v.mode].maxMinutes) ctx.addIssue({ code: 'custom', path: ['minutes'], message: `At most ${LIMITS[v.mode].maxMinutes} minutes.` });
});
// The banner asks for 1-200 characters (spec §12.9); a start needs a real reason (10+).
export const elevateReason = z.string().trim().min(1).max(500);
const elevateSchema = z.strictObject({ reason: elevateReason, approvalRequestId: uuid.optional() });
const endSchema = z.strictObject({ reason: z.string().trim().max(500).optional() });
const listSchema = z.strictObject({ orgId: uuid.optional(), live: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(), cursor: uuid.optional() });

const COLUMNS = `s.id, s.staff_user_id, s.org_id, s.mode, s.target_user_id, s.reason, s.ticket_ref, s.write_allowed,
  s.write_elevated_at, s.approval_request_id, s.break_glass, s.auth_session_id, s.started_at, s.expires_at,
  s.ended_at, s.ended_reason, s.via`;
export const RETURNING = COLUMNS.replaceAll('s.', '');
/** A person's name for the session lists: their display name, else their email (staff side only). */
const PERSON_NAME = (u) => `coalesce(nullif(${u}.display_name, ''), ${u}.email::text)`;
const iso = (v) => (v instanceof Date ? v.toISOString() : v ?? null);

export function toView(r) {
  return Object.freeze({ id: r.id, staffUserId: r.staff_user_id, orgId: r.org_id, mode: r.mode,
    targetUserId: r.target_user_id ?? null, reason: r.reason, ticketRef: r.ticket_ref ?? null,
    writeAllowed: r.write_allowed, writeElevatedAt: iso(r.write_elevated_at), approvalRequestId: r.approval_request_id ?? null,
    breakGlass: r.break_glass, startedAt: iso(r.started_at), expiresAt: iso(r.expires_at), endedAt: iso(r.ended_at),
    endedReason: r.ended_reason ?? null, via: r.via ?? 'platform' });
}

/**
 * The live support session behind a request, in the shape can() reads as principal.support; null when it
 * has ended or expired. For the request pipeline (identity lane), inside its own transaction.
 * @param {import('../db/tx.js').Queryable} q
 * @param {string|null} supportSessionId sessions.support_session_id
 * @param {number} now
 */
export async function readSupport(q, supportSessionId, now) {
  if (!supportSessionId) return null;
  const { rows: [r] } = await q.query(`select ${COLUMNS} from app.support_sessions s where s.id = $1
    and s.ended_at is null and s.expires_at > $2::timestamptz`, [supportSessionId, new Date(now).toISOString()]);
  if (!r) return null;
  const base = { id: r.id, orgId: r.org_id, mode: r.mode, staffUserId: r.staff_user_id,
    targetUserId: r.target_user_id ?? undefined, writeAllowed: r.write_allowed, expiresAt: r.expires_at.getTime(),
    breakGlass: r.break_glass, via: r.via ?? 'platform' };
  if (base.via !== 'integrator') return Object.freeze(base);
  // An integrator's people: what they hold in the parent now (checked on every request, so losing
  // customers.manage there ends the rights here at once).
  const parentOrgId = (await q.query('select parent_org_id from app.orgs where id = $1', [r.org_id])).rows[0]?.parent_org_id ?? null;
  const parentPerms = parentOrgId ? await parentRights(q, parentOrgId, r.staff_user_id, now) : frozenSet([]);
  return Object.freeze({ ...base, parentOrgId, parentPerms });
}

/**
 * The org permissions a person holds as an active member of an active integrator, within its plan.
 * @param {import('../db/tx.js').Queryable} q
 * @returns {Promise<ReadonlySet<string>>}
 */
export async function parentRights(q, parentOrgId, userId, now) {
  const { snapshot } = await readSnapshot(q, { orgId: parentOrgId, userId, now });
  const m = snapshot.membership;
  if (snapshot.org.status !== 'active' || snapshot.org.kind !== 'integrator' || m?.status !== 'active' || m.userId !== userId) {
    return frozenSet([]);
  }
  return frozenSet([...m.perms].filter((p) => !checkFeature(snapshot, getPermission(p).feature ?? null)));
}

/**
 * Emails the org's Owners that someone started working in it (template support_access), unless the org
 * turned that off (security.supportEmails === false). In the session's transaction.
 * @param {import('../db/tx.js').Queryable} q
 * @param {{ notify?: import('./common.js').Notify }} deps
 * @param {{ org: { id: string, name: string, security?: Record<string, unknown> }, staffUserId: string,
 *   reason?: string, now: number, from?: string }} input  from: shown after the name, e.g. the integrator
 */
export async function notifyOwners(q, deps, { org, staffUserId, reason, now, from }) {
  if (org.security?.supportEmails === false) return;
  const name = (await q.query('select display_name from app.users where id = $1', [staffUserId])).rows[0]?.display_name ?? 'Support';
  const { rows } = await q.query(`select distinct u.email::text as email from app.memberships m join app.users u on u.id = m.user_id
      join app.roles r on r.id = m.role_id
    where m.org_id = $1 and m.status = 'active' and u.status = 'active' and r.key = 'owner' and r.org_id is null order by 1`, [org.id]);
  const when = `${new Date(now).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  for (const { email } of rows) {
    await notify(deps, q, { to: email, template: 'support_access', params: { orgName: org.name,
      staffName: (from ? `${name} (${from})` : name).slice(0, 200), reason: reason?.slice(0, 200), when } });
  }
}

/** The same staff member without the support session (platform checks are made as themselves). */
const asThemselves = (actor) => ({ ...actor, principal: { ...actor.principal, support: undefined } });

/** "View as": an active member of the org, active, and not platform staff (so never a Super Admin). */
async function checkTarget(q, orgId, userId) {
  const { rows: [r] } = await q.query(`select u.status, u.is_platform_staff,
      exists (select 1 from app.platform_staff ps where ps.user_id = u.id and ps.revoked_at is null) as staff,
      exists (select 1 from app.memberships m where m.user_id = u.id and m.org_id = $2 and m.status = 'active') as member
    from app.users u where u.id = $1`, [userId, orgId]);
  if (!r || !r.member || r.status !== 'active') throw refuse('NOT_FOUND', 404, undefined, 'That person is not an active member of this org.');
  if (r.staff || r.is_platform_staff) throw refuse('TARGET_IS_STAFF', 403, undefined, 'Platform staff cannot be viewed as.');
}

/**
 * Links the support session to the live auth session and gives it a new token, or refuses when that session
 * is no longer live. orgId null: back to the staff member's own context.
 */
export async function relink(q, { authSessionId, userId, supportSessionId, orgId, now }) {
  const token = newToken();
  const { rowCount } = await q.query(`update app.sessions set token_hash = $3, support_session_id = $4, active_org_id = $5
    where id = $1 and user_id = $2 and revoked_at is null and idle_expires_at > $6::timestamptz
      and absolute_expires_at > $6::timestamptz`,
  [authSessionId, userId, hashToken(token), supportSessionId, orgId, new Date(now).toISOString()]);
  if (rowCount === 0) throw refuse('SESSION_ENDED', 401, undefined, 'Your sign-in has ended. Sign in again.');
  return token;
}

/**
 * What an elevation asks the approval gate for: the session as it is (mode, target, its full length, so a
 * retry asks for the same thing), now with write.
 */
function writeRequestOf(row, body) {
  const minutes = Math.round((Date.parse(iso(row.expires_at)) - Date.parse(iso(row.started_at))) / MIN);
  return { mode: row.mode, targetUserId: row.target_user_id ?? null, reason: body.reason, minutes, write: true,
    approvalRequestId: body.approvalRequestId };
}

/**
 * @param {import('./common.js').PlatformDeps & { gate?: (q: import('../db/tx.js').Queryable,
 *   input: { actor: object, org: object, body: object }) => Promise<{ approvalRequestId?: string|null,
 *   breakGlass?: boolean, pending?: object }> }} deps
 *   gate: the approval / break-glass check (approvals.js); none means no org requires approval.
 */
export function createSupportSessions(deps) {
  checkPlatformDeps(deps);
  const run = (fn) => deps.sys.system('platform-console', fn);
  const audit = (q, actor, row, action, details = {}) => platformAudit(deps, actor, q, { orgId: row.org_id,
    action, resourceType: 'support_session', resourceId: row.id, supportSessionId: row.id, details });

  return Object.freeze({
    /**
     * Starts a session, or (approval required) returns { pending } instead. Returns { session, token }.
     * actor.principal.sessionId is the staff member's auth session.
     */
    async start(actor, input) {
      const body = parseInput(startSchema, input);
      if (actor?.principal?.support) throw refuse('SUPPORT_SESSION_ACTIVE', 409, undefined, 'Leave the current support session first.');
      return run(async (q) => {
        const org = await readOrg(q, body.orgId);
        requirePlatform(actor, ENTER_PERM[body.mode], org);
        if (body.write) requirePlatform(actor, WRITE_PERM[body.mode], org);
        if (body.mode === 'impersonate') await checkTarget(q, org.id, body.targetUserId);
        await notBusy(q, actor.principal.sessionId, actor.ctx.now);
        const gate = deps.gate ? await deps.gate(q, { actor, org, body }) : {};
        if (gate.pending) return Object.freeze({ pending: gate.pending });
        const now = actor.ctx.now;
        const minutes = body.minutes ?? LIMITS[body.mode].defaultMinutes;
        const { rows: [row] } = await q.query(`insert into app.support_sessions (staff_user_id, org_id, mode, target_user_id,
            reason, ticket_ref, write_allowed, write_elevated_at, write_reason, approval_request_id, break_glass,
            auth_session_id, started_at, expires_at)
          values ($1, $2, $3, $4, $5, $6, $7, case when $7 then $11::timestamptz end, case when $7 then $5 end, $8, $9, $10,
            $11::timestamptz, $12::timestamptz) returning ${RETURNING}`,
        [actor.principal.userId, org.id, body.mode, body.targetUserId ?? null, body.reason, body.ticketRef ?? null,
          body.write === true, gate.approvalRequestId ?? null, gate.breakGlass === true, actor.principal.sessionId,
          new Date(now).toISOString(), new Date(now + minutes * MIN).toISOString()]);
        const token = await relink(q, { authSessionId: actor.principal.sessionId, userId: actor.principal.userId,
          supportSessionId: row.id, orgId: org.id, now });
        await audit(q, actor, row, 'support.session.start', { mode: body.mode, targetUserId: body.targetUserId ?? null,
          minutes, write: body.write === true, ticketRef: body.ticketRef ?? null, reason: body.reason,
          breakGlass: gate.breakGlass === true, approvalRequestId: gate.approvalRequestId ?? null });
        // Break-glass has told the Owners already (break_glass).
        if (!gate.breakGlass) await notifyOwners(q, deps, { org, staffUserId: actor.principal.userId, reason: body.reason, now });
        return Object.freeze({ session: toView(row), token });
      });
    },

    /**
     * Write access for the caller's own live session: the write permission of its mode, with step-up.
     * Where the org requires approval (spec §11.4), an approval binds its write flag, so going from read to
     * write needs a new one that covers write: { pending } until an approver says yes, then the request's
     * approvalRequestId spends it. Break-glass sessions already passed the gate their own way.
     * @returns {Promise<object>} the session view, or { pending: {approvalRequestId, existing, expiresAt} }
     */
    async elevate(actor, supportSessionId, input) {
      const body = parseInput(elevateSchema, input);
      return run(async (q) => {
        const row = await liveRow(q, supportSessionId, actor.ctx.now);
        if (!row || row.staff_user_id !== actor.principal.userId) throw refuse('NOT_FOUND', 404);
        const org = await readOrg(q, row.org_id);
        requirePlatform(asThemselves(actor), WRITE_PERM[row.mode], org);
        if (row.write_allowed) return toView(row);
        const gate = deps.gate && !row.break_glass
          ? await deps.gate(q, { actor, org, body: writeRequestOf(row, body) }) : {};
        if (gate.pending) return Object.freeze({ pending: gate.pending });
        const { rows: [next] } = await q.query(`update app.support_sessions set write_allowed = true,
            write_elevated_at = $2::timestamptz, write_reason = $3 where id = $1 returning ${RETURNING}`,
        [row.id, new Date(actor.ctx.now).toISOString(), body.reason]);
        await audit(q, actor, next, 'support.session.elevate', { reason: body.reason,
          approvalRequestId: gate.approvalRequestId ?? null });
        return toView(next);
      });
    },

    /**
     * Ends a live session: the caller's own ('ended', and a new token for their cookie), or another staff
     * member's with platform.orgs.manage over the org ('revoked_by_platform').
     */
    async end(actor, supportSessionId, input = {}) {
      const body = parseInput(endSchema, input);
      return run(async (q) => {
        const row = await liveRow(q, supportSessionId, actor.ctx.now);
        if (!row) throw refuse('NOT_FOUND', 404);
        const own = row.staff_user_id === actor.principal.userId;
        if (!own) requirePlatform(asThemselves(actor), 'platform.orgs.manage', await readOrg(q, row.org_id));
        const ended = await finish(q, row, own ? 'ended' : 'revoked_by_platform', actor.ctx.now);
        const token = own ? await relink(q, { authSessionId: row.auth_session_id, userId: row.staff_user_id,
          supportSessionId: null, orgId: null, now: actor.ctx.now }) : null;
        await audit(q, actor, ended, 'support.session.end', { endedReason: ended.ended_reason, reason: body.reason ?? null });
        return Object.freeze({ session: toView(ended), token });
      });
    },

    /** The expiry job: ends every session past its time. Returns how many ended. */
    async expireDue(now) {
      return run(async (q) => {
        const { rows } = await q.query(`update app.support_sessions s set ended_at = s.expires_at, ended_reason = 'expired'
          where s.ended_at is null and s.expires_at <= $1::timestamptz returning ${COLUMNS}`, [new Date(now).toISOString()]);
        if (rows.length === 0) return 0;
        await q.query(`update app.sessions set support_session_id = null, active_org_id = null
          where support_session_id = any($1::uuid[])`, [rows.map((r) => r.id)]);
        for (const r of rows) {
          await (deps.audit ?? NO_AUDIT).write({ orgId: r.org_id, action: 'support.session.end', outcome: 'success',
            actorKind: 'system', actorUserId: null, platformVisible: true, supportSessionId: r.id,
            resourceType: 'support_session', resourceId: r.id, details: { endedReason: 'expired' } }, q);
        }
        return rows.length;
      });
    },

    /** Live and past sessions in the staff member's scope (newest first). */
    async list(actor, input = {}) {
      const filter = parseInput(listSchema, input);
      requirePlatform(actor, 'platform.orgs.read');
      return run(async (q) => {
        const params = [];
        const where = [scopeSql(actor.principal.staff, params, 'o.id', 'o.parent_org_id')];
        const add = (sql, value) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };
        if (filter.orgId) add('s.org_id = ?', filter.orgId);
        if (filter.live === true) add('s.ended_at is null and s.expires_at > ?::timestamptz', new Date(actor.ctx.now).toISOString());
        if (filter.cursor) add('s.id < ?', filter.cursor);
        const limit = filter.limit ?? 50;
        params.push(limit + 1);
        const { rows } = await q.query(`select ${COLUMNS}, o.name as org_name, ${PERSON_NAME('su')} as staff_name,
            ${PERSON_NAME('tu')} as target_name
          from app.support_sessions s join app.orgs o on o.id = s.org_id
            left join app.users su on su.id = s.staff_user_id left join app.users tu on tu.id = s.target_user_id
          where ${where.join(' and ')} order by s.id desc limit $${params.length}`, params);
        const items = rows.slice(0, limit).map((r) => Object.freeze({ ...toView(r), orgName: r.org_name,
          staffName: r.staff_name ?? '', targetName: r.target_user_id ? r.target_name ?? '' : null }));
        return Object.freeze({ items: Object.freeze(items), nextCursor: rows.length > limit ? items.at(-1).id : null });
      });
    },
  });
}

/** One live support session per auth session: leave it before starting another. */
export async function notBusy(q, authSessionId, now) {
  const { rows } = await q.query(`select 1 from app.sessions a join app.support_sessions s on s.id = a.support_session_id
    where a.id = $1 and s.ended_at is null and s.expires_at > $2::timestamptz`, [authSessionId, new Date(now).toISOString()]);
  if (rows.length) throw refuse('SUPPORT_SESSION_ACTIVE', 409, undefined, 'Leave the current support session first.');
}

export async function liveRow(q, id, now) {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  const { rows: [r] } = await q.query(`select ${COLUMNS} from app.support_sessions s where s.id = $1 and s.ended_at is null
    and s.expires_at > $2::timestamptz for update`, [id, new Date(now).toISOString()]);
  return r ?? null;
}

export async function finish(q, row, endedReason, now) {
  const { rows: [r] } = await q.query(`update app.support_sessions set ended_at = $2::timestamptz, ended_reason = $3
    where id = $1 returning ${RETURNING}`, [row.id, new Date(now).toISOString(), endedReason]);
  await q.query(`update app.sessions set support_session_id = null, active_org_id = null
    where support_session_id = $1`, [row.id]);
  return r;
}
