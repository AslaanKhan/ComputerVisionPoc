// Two-step sign-in status for the members page: per member, whether TOTP is set up (confirmed) and how
// many passkeys they have. nvr_app cannot read the credential tables (spec §4.3), so this reads them
// through db.system('auth') (SYSTEM_CALLERS: src/identity/mfa-summary.js may use only that reason), and only the two
// facts above ever leave it: never a secret, key, credential id or name.
//
// It answers only for users who are members (active or suspended) of the org, and refuses the whole
// call if any requested user is not one, so it can't be used to learn about people outside the org.
// The CALLER checks that the asking principal may see that org's members (members.read).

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
    if (typeof orgId !== 'string' || !UUID.test(orgId)) throw new MfaSummaryError('BAD_INPUT', 'an org id is a uuid');
    if (!Array.isArray(userIds) || userIds.length > MAX_USERS || !userIds.every((id) => typeof id === 'string' && UUID.test(id))) {
      throw new MfaSummaryError('BAD_INPUT', `user ids must be up to ${MAX_USERS} uuids`);
    }
    const wanted = [...new Set(userIds.map((id) => id.toLowerCase()))];
    if (wanted.length === 0) return Object.freeze({});
    const rows = await sys.system('auth', async (q) => (await q.query(SUMMARY, [orgId, wanted])).rows);
    if (rows.length !== wanted.length) throw new MfaSummaryError('NOT_MEMBER', 'some of these people are not members of this organisation');
    return Object.freeze(Object.fromEntries(rows.map((r) => [r.user_id, Object.freeze({ totp: r.totp === true, passkeys: Number(r.passkeys) })])));
  };

  return Object.freeze({ mfaSummaryFor });
}
