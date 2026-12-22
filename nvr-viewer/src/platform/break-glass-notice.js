// The org's own notice after a break-glass entry (spec §11.6): "Platform staff used emergency access on …",
// shown to the org's people on their capability document (`breakGlass: {at, staffName, endedAt}`) for
// NOTICE_DAYS after the session started. Read by a system capability (the staff member is not a member of
// the org, so the org cannot read their name); only their display name is given, never their email.

const DAY_MS = 86400e3;
/** How long the org is shown the notice after a break-glass session started. */
export const NOTICE_DAYS = 30;
/** What the org reads for a staff member without a display name. */
const NO_NAME = 'Platform staff';

/**
 * @typedef {{ at: string, staffName: string, endedAt: string|null }} BreakGlassNotice
 *   at: when the session started; endedAt: null while it is still running
 */

/**
 * The org's latest break-glass session that started within NOTICE_DAYS of `now`, or null.
 * @param {import('../db/tx.js').Queryable} q  a system transaction
 * @param {string} orgId
 * @param {number} now  ms
 * @returns {Promise<BreakGlassNotice|null>}
 */
export async function readBreakGlassNotice(q, orgId, now) {
  const { rows: [r] } = await q.query(`select s.started_at, s.ended_at, s.expires_at, nullif(u.display_name, '') as name
    from app.support_sessions s left join app.users u on u.id = s.staff_user_id
    where s.org_id = $1 and s.break_glass and s.started_at > $2::timestamptz and s.started_at <= $3::timestamptz
    order by s.started_at desc limit 1`, [orgId, new Date(now - NOTICE_DAYS * DAY_MS).toISOString(), new Date(now).toISOString()]);
  if (!r) return null;
  // A session nobody ended stops at its expiry: that is when it ended, once that time has passed.
  const end = r.ended_at ?? (new Date(r.expires_at).getTime() <= now ? r.expires_at : null);
  return Object.freeze({ at: new Date(r.started_at).toISOString(), staffName: r.name ?? NO_NAME,
    endedAt: end ? new Date(end).toISOString() : null });
}
