// Two-step sign-in status for the members page: per member, whether TOTP is set up (confirmed) and how
// many passkeys they have. nvr_app cannot read the credential tables (spec §4.3), so this reads them
// through db.system('auth') (SYSTEM_CALLERS: src/identity/mfa-summary.js may use only that reason), and only the two
// facts above ever leave it: never a secret, key, credential id or name.
//
// It answers only for users who are members (active or suspended) of the org, and refuses the whole
// call if any requested user is not one, so it can't be used to learn about people outside the org.
// The CALLER checks that the asking principal may see that org's members (members.read).
//
// lastActiveFor(): when each member last used the app, from their own sign-in sessions (not support
// sessions, which belong to the staff member), rounded down to the hour: enough for "last active", and
// no finer trail of someone's activity. Same membership check.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_USERS = 500;

/** A refusal: NOT_MEMBER (a requested user is not in the org) or BAD_INPUT. */
export class MfaSummaryError extends Error {
  /** @param {'NOT_MEMBER'|'BAD_INPUT'} code @param {string} message */
  constructor(code, message) { super(message); this.name = 'MfaSummaryError'; this.code = code; }
}

const SUMMARY = `select m.user_id,
    exists (select 1 from app.totp_credentials t where t.user_id = m.user_id and t.confirmed_at is not null) as totp,
    (select count(*)::int from app.webauthn_credentials c where c.user_id = m.user_id) as passkeys
  from app.memberships m
  where m.org_id = $1 and m.user_id = any($2::uuid[])`;

const LAST_ACTIVE = `select m.user_id,
    (select date_trunc('hour', max(s.last_seen_at)) from app.sessions s where s.user_id = m.user_id and s.kind = 'user') as last_active
  from app.memberships m
  where m.org_id = $1 and m.user_id = any($2::uuid[])`;

/** The distinct, lower-case user ids, or BAD_INPUT. */
function checkInput(orgId, userIds) {
  if (typeof orgId !== 'string' || !UUID.test(orgId)) throw new MfaSummaryError('BAD_INPUT', 'an org id is a uuid');
  if (!Array.isArray(userIds) || userIds.length > MAX_USERS || !userIds.every((id) => typeof id === 'string' && UUID.test(id))) {
    throw new MfaSummaryError('BAD_INPUT', `user ids must be up to ${MAX_USERS} uuids`);
  }
  return [...new Set(userIds.map((id) => id.toLowerCase()))];
}

/**
 * @param {{ sys: import('../db/tx.js').SystemDb }} deps  systemFor('src/identity/mfa-summary.js')
 */
export function createMfaSummary({ sys }) {
  if (!sys || typeof sys.system !== 'function') throw new TypeError('the MFA summary needs the system capability');

  /**
   * @param {string} orgId
   * @param {readonly string[]} userIds members of that org (at most 500)
   * @returns {Promise<Readonly<Record<string, Readonly<{ totp: boolean, passkeys: number }>>>>}
   * @throws {MfaSummaryError}
   */
  const mfaSummaryFor = async (orgId, userIds) => {
    const rows = await membersRows(SUMMARY, orgId, userIds);
    return Object.freeze(Object.fromEntries(rows.map((r) => [r.user_id, Object.freeze({ totp: r.totp === true, passkeys: Number(r.passkeys) })])));
  };

  /**
   * @param {string} orgId
   * @param {readonly string[]} userIds members of that org (at most 500)
   * @returns {Promise<Readonly<Record<string, string|null>>>} ISO time to the hour, or null (never signed in)
   * @throws {MfaSummaryError}
   */
  const lastActiveFor = async (orgId, userIds) => {
    const rows = await membersRows(LAST_ACTIVE, orgId, userIds);
    return Object.freeze(Object.fromEntries(rows.map((r) => [r.user_id, r.last_active ? new Date(r.last_active).toISOString() : null])));
  };

  /** The query's rows for these members; NOT_MEMBER if any is not one. */
  async function membersRows(sql, orgId, userIds) {
    const wanted = checkInput(orgId, userIds);
    if (wanted.length === 0) return [];
    const rows = await sys.system('auth', async (q) => (await q.query(sql, [orgId, wanted])).rows);
    if (rows.length !== wanted.length) throw new MfaSummaryError('NOT_MEMBER', 'some of these people are not members of this organisation');
    return rows;
  }

  return Object.freeze({ mfaSummaryFor, lastActiveFor });
}
