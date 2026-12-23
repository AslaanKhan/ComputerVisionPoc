// Closing an account that belongs to nothing any more (a soft delete).
//
// One rule: an account stays while it belongs somewhere (a membership in any org, active or suspended; something
// shared with it directly; platform staff). Removed from one of several orgs, a person only loses that org.
// Removed from the last one, the account is closed: users.status 'deleted', every session ended, and the
// password, authenticator app, recovery codes, passkeys and linked sign-ins erased. The row itself stays, so
// the audit log still says who did what, and saved views come back with them.
//
// A closed account counts as no account: an invitation to its address offers "create your account" again, and
// accepting it reopens this same row with a new name and password (invitations.js). Nothing is given away by
// that: it has no rights anywhere, and its old password and second factor no longer exist.
//
// closeIfUnused() runs right after a removal; closeUnused() is the job that catches the rest (an org purged
// after its grace, the last share withdrawn, a failure in between).
import { NO_AUDIT } from './sign-in.js';

/** How long a withdrawn share must be gone before the job closes the account: it may be on its way to being replaced. */
export const QUIET_MS = 86_400_000;
/** A new account gets what it was made for within seconds (share-email.js); the job leaves it alone this long. */
const NEW_MS = 3_600_000;
const BATCH = 200;

/** Belongs to nothing. An ended share still counts until it is withdrawn: the sharer can extend it. */
const UNUSED = `u.status = 'active' and not u.is_platform_staff
  and not exists (select 1 from app.platform_staff ps where ps.user_id = u.id and ps.revoked_at is null)
  and not exists (select 1 from app.memberships m where m.user_id = u.id)
  and not exists (select 1 from app.grants g where g.subject_user_id = u.id and g.revoked_at is null)`;

const FORGET = Object.freeze(['password_credentials', 'totp_credentials', 'recovery_codes', 'webauthn_credentials',
  'oidc_identities', 'email_tokens', 'auth_challenges'].map((table) => `delete from app.${table} where user_id = $1`));

/**
 * @param {{ sys: import('../db/tx.js').SystemDb,   // systemFor('src/identity/close-account.js')
 *   sessions: { endOthers: Function }, audit?: import('../tenancy/actor.js').Audit, now?: () => number,
 *   log?: { warn?: (m: string) => void } }} deps
 */
export function createAccountCloser({ sys, sessions, audit = NO_AUDIT, now = Date.now, log }) {
  if (!sys || typeof sys.system !== 'function') throw new TypeError('closing accounts needs the system capability');

  /** Closes the account if it belongs to nothing. @returns {Promise<boolean>} whether it was closed */
  const closeIfUnused = (userId) => sys.system('auth', async (q) => {
    // Locked first: joining an org takes a key-share lock on this row, so a join and a close never cross.
    await q.query('select 1 from app.users where id = $1 for update', [userId]);
    const { rowCount } = await q.query(`update app.users u set status = 'deleted' where u.id = $1 and ${UNUSED}`, [userId]);
    if (rowCount !== 1) return false;
    await sessions.endOthers(userId, { reason: 'account_closed' }, q);
    for (const sql of FORGET) await q.query(sql, [userId]);
    await audit.write({ orgId: null, action: 'account.close', outcome: 'success', actorKind: 'system', actorUserId: null,
      resourceType: 'user', resourceId: userId }, q);
    return true;
  });

  /** After a removal has committed. It never fails the removal: the job closes the account later. */
  async function afterRemoval(userId) {
    try {
      await closeIfUnused(userId);
    } catch (err) {
      log?.warn?.(`closing an unused account failed (${err?.code ?? err?.name ?? 'error'}); it is tried again later`);
    }
  }

  /** The job. @returns {Promise<number>} how many were closed */
  async function closeUnused() {
    const { rows } = await sys.system('auth', (q) => q.query(`select u.id from app.users u where ${UNUSED} and u.created_at < $2
        and not exists (select 1 from app.grants g where g.subject_user_id = u.id and g.revoked_at >= $1)
      order by u.id limit ${BATCH}`, [new Date(now() - QUIET_MS), new Date(now() - NEW_MS)]));
    let closed = 0;
    for (const { id } of rows) if (await closeIfUnused(id)) closed += 1;
    return closed;
  }

  return Object.freeze({ closeIfUnused, afterRemoval, closeUnused });
}
