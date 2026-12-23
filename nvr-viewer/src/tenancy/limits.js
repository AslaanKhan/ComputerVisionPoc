// Counted limits (spec §6.3, T4.1). Whatever creates a counted thing calls checkLimit inside its own
// creating transaction, before the insert: it locks the org row (so concurrent creates for one org queue
// up), counts, and refuses with 409 LIMIT_REACHED {limit, used} when the new ones would not fit. Lowering a
// limit never deletes anything: cameras over it stay present but are not viewable (camerasOverLimit).
//
// Call sites (each in its own insert transaction, with the org's snapshot entitlements):
//   limit.recorders    recorder create (src/repos/recorders.pg.js)
//   limit.members      invitation create (src/identity/invitations.js); a member set back to active (members.js)
//   limit.views        view create (src/repos/views.pg.js), shared and personal alike
//   limit.guestLinks   share link create; limit.apiKeys: API key create
//   limit.customerOrgs child org create (platform/integrator, as nvr_system: children are not visible to nvr_app)
//   limit.cameras      not refused at discovery: camerasOverLimit marks the extra ones not viewable

import { TenancyError } from './errors.js';

/** key -> the SQL that counts what the limit covers, for org $1. */
const COUNTS = Object.freeze({
  'limit.recorders': 'select count(*) as n from app.recorders where org_id = $1',
  'limit.cameras': 'select count(*) as n from app.cameras where org_id = $1 and present',
  'limit.members': `select (select count(*) from app.memberships where org_id = $1 and status = 'active')
    + (select count(*) from app.invitations where org_id = $1 and accepted_at is null and revoked_at is null
       and expires_at > now()) as n`,
  // Personal views of other people are hidden from nvr_app: app.count_views counts them all (0015).
  'limit.views': 'select app.count_views($1) as n',
  'limit.guestLinks': `select count(*) as n from app.share_links where org_id = $1 and revoked_at is null
    and valid_until > now() and (max_uses is null or use_count < max_uses)`,
  'limit.apiKeys': `select count(*) as n from app.api_keys where org_id = $1 and revoked_at is null
    and (expires_at is null or expires_at > now())`,
  'limit.customerOrgs': `select count(*) as n from app.orgs where parent_org_id = $1
    and status <> 'pending_deletion'`,
});

/** What an org's own transaction can count: its customer orgs are not visible to it (see above). */
const OWN_COUNTS = Object.keys(COUNTS).filter((key) => key !== 'limit.customerOrgs');

/**
 * How much of each counted limit the org uses now, for showing (no locks, nothing is refused).
 * @param {import('../db/tx.js').Queryable} q @param {string} orgId
 * @returns {Promise<Record<string, number>>}
 */
export async function countUsed(q, orgId) {
  const used = {};
  for (const key of OWN_COUNTS) used[key] = Number((await q.query(COUNTS[key], [orgId])).rows[0].n);
  return used;
}

/** The limits checkLimit counts. */
export const COUNTED_LIMITS = Object.freeze(Object.keys(COUNTS));

/**
 * The org's limit for a key: a number, or null for unlimited. A missing or switched-off entitlement is 0
 * (refuse rather than allow without a limit).
 * @param {import('../features/entitlements.js').Entitlements} entitlements
 * @param {string} key
 * @returns {number|null}
 */
export function limitOf(entitlements, key) {
  const e = entitlements?.get(key);
  if (!e || e.enabled === false) return 0;
  return e.limit === null ? null : Number(e.limit);
}

/**
 * Inside the creating (write) transaction: locks the org row, counts, and throws LIMIT_REACHED unless
 * `adding` more still fit. Returns what it found (used: null when unlimited, which needs no count).
 * @param {import('../db/tx.js').Queryable} q
 * @param {{ orgId: string, key: string, entitlements: import('../features/entitlements.js').Entitlements,
 *   adding?: number }} input
 * @returns {Promise<{ limit: number|null, used: number|null }>}
 */
export async function checkLimit(q, { orgId, key, entitlements, adding = 1 }) {
  if (!Object.hasOwn(COUNTS, key)) throw new TypeError(`checkLimit: ${key} is not a counted limit`);
  if (!Number.isInteger(adding) || adding < 1) throw new TypeError('checkLimit: adding must be a positive integer');
  const limit = limitOf(entitlements, key);
  if (limit === null) return { limit: null, used: null };
  const locked = await q.query('select id from app.orgs where id = $1 for update', [orgId]);
  if (locked.rows.length === 0) {
    throw new TypeError('checkLimit: the org row could not be locked; call it inside the creating write transaction');
  }
  const { rows } = await q.query(COUNTS[key], [orgId]);
  const used = Number(rows[0].n);
  if (used + adding > limit) throw new TenancyError('LIMIT_REACHED', { details: { limit, used } });
  return { limit, used };
}

/**
 * The present cameras beyond limit.cameras: the first `limit` cameras (by first_seen_at, then id) stay
 * viewable, and the rest are returned. Empty when unlimited.
 * @param {import('../db/tx.js').Queryable} q
 * @param {{ orgId: string, entitlements: import('../features/entitlements.js').Entitlements }} input
 * @returns {Promise<readonly string[]>} camera ids
 */
export async function camerasOverLimit(q, { orgId, entitlements }) {
  const limit = limitOf(entitlements, 'limit.cameras');
  if (limit === null) return Object.freeze([]);
  const { rows } = await q.query(`select id from app.cameras where org_id = $1 and present
    order by first_seen_at, id offset $2`, [orgId, limit]);
  return Object.freeze(rows.map((r) => r.id));
}
