// T5.6: break-glass (spec §11.6). In an emergency, a Super Admin may enter (or view as) an org that requires
// approval without one: platform.breakGlass (Super Admins only) with a passkey step-up (a TOTP step-up while
// passkeys are unavailable, behind the config flag; can() decides), a reason of at least 30 characters, and
// at most 60 minutes. The session is marked break_glass; every Owner of the org and every other Super Admin
// is emailed at once, and the org sees a red banner (breakGlassBanner) on its next visits.
//
// Wiring: createSupportGate({ ..., breakGlass: createBreakGlassCheck(deps) }) (approvals.js).

import { notify, platformAudit, refuse, requirePlatform } from './common.js';

export const MIN_REASON = 30;
export const MAX_MINUTES = 60;
/** How long the org's banner keeps showing a break-glass entry. */
export const BANNER_DAYS = 30;

const issue = (path, message) => refuse('VALIDATION', 400, { issues: [{ path, message }] });

/** Every Owner of the org and every other active Super Admin. */
async function recipients(q, orgId, staffUserId) {
  const { rows } = await q.query(`select distinct u.email::text as email from app.users u where u.status = 'active' and (
      exists (select 1 from app.memberships m join app.roles r on r.id = m.role_id where m.user_id = u.id
        and m.org_id = $1 and m.status = 'active' and r.key = 'owner' and r.org_id is null)
      or (u.id <> $2 and exists (select 1 from app.platform_staff ps join app.roles r on r.id = ps.platform_role_id
        where ps.user_id = u.id and ps.revoked_at is null and r.key = 'super_admin')))
    order by 1`, [orgId, staffUserId]);
  return rows.map((r) => r.email);
}

/**
 * The break-glass check that approvals.js's gate calls (in the session's transaction).
 * @param {{ audit: object, notify?: object }} deps  no capability: it runs in the gate's transaction
 */
export function createBreakGlassCheck(deps) {
  return async function breakGlass(q, { actor, org, body }) {
    requirePlatform(actor, 'platform.breakGlass', org);
    if (body.reason.trim().length < MIN_REASON) throw issue('reason', `Give a reason of at least ${MIN_REASON} characters.`);
    if ((body.minutes ?? 0) > MAX_MINUTES) throw issue('minutes', `Break-glass lasts at most ${MAX_MINUTES} minutes.`);
    const staffName = (await q.query('select display_name from app.users where id = $1', [actor.principal.userId]))
      .rows[0]?.display_name ?? 'A Super Admin';
    const when = new Date(actor.ctx.now).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    for (const to of await recipients(q, org.id, actor.principal.userId)) {
      await notify(deps, q, { to, template: 'break_glass', params: { staffName, reason: body.reason.trim().slice(0, 200), when } });
    }
    await platformAudit(deps, actor, q, { orgId: org.id, action: 'support.breakglass', resourceType: 'org',
      resourceId: org.id, details: { mode: body.mode, targetUserId: body.targetUserId ?? null, reason: body.reason } });
  };
}

/**
 * The org's red banner: the latest break-glass entry in the last BANNER_DAYS, or null. For the org's
 * capability or settings page (web lane), in a transaction that can read the org's support sessions.
 * @param {import('../db/tx.js').Queryable} q
 * @param {string} orgId
 * @param {number} now
 * @returns {Promise<Readonly<{ at: string, staffName: string|null, endedAt: string|null }>|null>}
 */
export async function breakGlassBanner(q, orgId, now) {
  const { rows: [r] } = await q.query(`select s.started_at, s.ended_at, u.display_name from app.support_sessions s
      left join app.users u on u.id = s.staff_user_id
    where s.org_id = $1 and s.break_glass and s.started_at > $2::timestamptz order by s.started_at desc limit 1`,
  [orgId, new Date(now - BANNER_DAYS * 86400e3).toISOString()]);
  if (!r) return null;
  return Object.freeze({ at: r.started_at.toISOString(), staffName: r.display_name ?? null,
    endedAt: r.ended_at ? r.ended_at.toISOString() : null });
}
