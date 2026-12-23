// The signed-in user's own account (user-management spec §12.1 "me"): who they are, their orgs, their
// second factors, profile changes and the password change (§10.2: needs the current password; bumps
// security_version so every other session ends; emails a notification).
//
// Memberships are tenant rows a user can't list by RLS without knowing the org ids, and credentials are
// nvr_system only, so this reads through db.system('auth') (SYSTEM_CALLERS: src/identity/account.js). It
// only ever reads or changes the rows of the user id it is given; the routes pass the session's own.
import { checkPasswordPolicy } from './password-policy.js';
import { frozenMap, frozenSet } from '../policy/frozen.js';
import { readSupport } from '../platform/support-sessions.js';
import { readBreakGlassNotice } from '../platform/break-glass-notice.js';
import { NO_AUDIT } from './sign-in.js';

/** The email template of each account event the identity services report. */
const NOTICE_TEMPLATES = Object.freeze({ sign_in_failures: 'account_locked', password_changed: 'password_changed' });

/**
 * @typedef {Readonly<{ id: string, email: string, displayName: string, locale: string, timezone: string|null,
 *   mfa: Readonly<{ totp: boolean, passkeys: number }> }>} MeUser
 * @typedef {Readonly<{ id: string, name: string, kind: string, role: string, isActive: boolean }>} MeOrg
 * @typedef {Readonly<{ user: MeUser, orgs: readonly MeOrg[], staff?: Readonly<{ role: string }> }>} MeDocument
 */

const PASSWORD_CHANGE_TEXT = Object.freeze({
  INVALID_CREDENTIALS: 'the current password is wrong',
  WEAK_PASSWORD: 'the new password breaks the password rules',
  RATE_LIMITED: 'too many wrong passwords; wait a little',
});

/** Why a password change was refused (the route turns each into an answer). */
export class PasswordChangeError extends Error {
  /**
   * @param {'INVALID_CREDENTIALS'|'WEAK_PASSWORD'|'RATE_LIMITED'} code @param {string[]} [problems]
   * @param {number} [retryAfter] RATE_LIMITED: seconds to wait
   */
  constructor(code, problems = [], retryAfter = 0) {
    super(PASSWORD_CHANGE_TEXT[code]);
    this.name = 'PasswordChangeError';
    this.code = code;
    this.problems = Object.freeze([...problems]);
    this.retryAfter = retryAfter;
  }
}

const ORGS_SQL = `select o.id, o.name, o.kind, r.name as role
  from app.memberships m join app.orgs o on o.id = m.org_id join app.roles r on r.id = m.role_id
  where m.user_id = $1 and m.status = 'active' and o.status not in ('pending_deletion', 'deleted') order by o.name, o.id`;

/** An org of theirs that is closed to them now, and why: suspended, being deleted, or their own membership paused. */
const CLOSED_ORG_SQL = `select o.name, case when o.status <> 'active' then o.status else 'member_suspended' end as why
  from app.memberships m join app.orgs o on o.id = m.org_id
  where m.user_id = $1 and (o.status <> 'active' or m.status = 'suspended') order by o.name, o.id limit 1`;

const STAFF_SQL = `select r.name as role from app.platform_staff ps join app.roles r on r.id = ps.platform_role_id
  where ps.user_id = $1 and ps.revoked_at is null`;

/** @param {Record<string, any>} u @param {Record<string, any>} f @returns {MeUser} */
const toUser = (u, f) => Object.freeze({
  id: u.id, email: u.email, displayName: u.display_name, locale: u.locale, timezone: u.timezone ?? null,
  mfa: Object.freeze({ totp: f.totp === true, passkeys: Number(f.passkeys) }),
});

/**
 * @param {{ sys: import('../db/tx.js').SystemDb, sessions: ReturnType<typeof import('./sessions.js').createSessions>,
 *   hasher: { verify: (phc: string, pw: string) => Promise<boolean>, hash: (pw: string) => Promise<string> },
 *   throttle: ReturnType<typeof import('./throttle.js').createThrottle>,
 *   notify?: (event: { kind: 'password_changed'|'sign_in_failures', userId: string }) => Promise<void>|void,
 *   audit?: { write: (entry: object) => unknown },
 *   outbox?: { compose: Function, enqueue: Function }|null }} deps
 *   sys: the capability of 'src/identity/account.js'; throttle: the sign-in throttle, which the password
 *   change counts against (it guesses the current password); outbox: the email outbox
 *   (src/identity/email/outbox.js), for notice()
 */
export function createAccount({ sys, sessions, hasher, throttle, notify = () => {}, audit = NO_AUDIT, outbox = null }) {
  if (!sys || typeof sys.system !== 'function') throw new TypeError('the account service needs the system capability');
  if (!throttle) throw new TypeError('the account service needs the sign-in throttle');

  const readUser = async (q, userId) => {
    const u = (await q.query(`select id, email, display_name, locale, timezone from app.users
      where id = $1 and status = 'active'`, [userId])).rows[0];
    if (!u) return null;
    const f = (await q.query(`select
        exists (select 1 from app.totp_credentials where user_id = $1 and confirmed_at is not null) as totp,
        (select count(*)::int from app.webauthn_credentials where user_id = $1) as passkeys`, [userId])).rows[0];
    return toUser(u, f);
  };

  /**
   * The /api/me document. The active org is the session's, else the first one.
   * @param {string} userId @param {string|null} activeOrgId
   * @returns {Promise<MeDocument|null>}
   */
  const me = (userId, activeOrgId = null) => sys.system('auth', async (q) => {
    const user = await readUser(q, userId);
    if (!user) return null;
    const rows = (await q.query(ORGS_SQL, [userId])).rows;
    const active = rows.some((o) => o.id === activeOrgId) ? activeOrgId : rows[0]?.id ?? null;
    const orgs = Object.freeze(rows.map((o) => Object.freeze({ id: o.id, name: o.name, kind: o.kind, role: o.role, isActive: o.id === active })));
    const staff = (await q.query(STAFF_SQL, [userId])).rows[0];
    return Object.freeze({ user, orgs, ...(staff ? { staff: Object.freeze({ role: staff.role }) } : {}) });
  });

  /**
   * For someone with no org they can use: the one closed to them, so the page can say what happened.
   * @param {string} userId @returns {Promise<Readonly<{ name: string, why: 'suspended'|'pending_deletion'|'member_suspended' }>|null>}
   */
  const closedOrgOf = (userId) => sys.system('auth', async (q) => {
    const row = (await q.query(CLOSED_ORG_SQL, [userId])).rows[0];
    return row ? Object.freeze({ name: row.name, why: row.why }) : null;
  });

  /**
   * Changes the profile fields a user may change themselves.
   * @param {string} userId @param {{ displayName?: string, locale?: string, timezone?: string|null }} patch  validated
   * @returns {Promise<MeUser|null>}
   */
  const updateProfile = (userId, patch) => sys.system('auth', async (q) => {
    await q.query(`update app.users set display_name = coalesce($2, display_name), locale = coalesce($3, locale),
        timezone = case when $5 then $4 else timezone end
      where id = $1 and status = 'active'`,
    [userId, patch.displayName ?? null, patch.locale ?? null, patch.timezone ?? null, patch.timezone !== undefined]);
    return readUser(q, userId);
  });

  /** A wrong current password: counted as a failed sign-in (the 10th in a row tells the owner), then refused. */
  async function refusePassword(userId, ip) {
    const { notifyOwner } = await throttle.recordFailure({ ip, userId });
    if (notifyOwner) await notify({ kind: 'sign_in_failures', userId });
    await audit.write({ action: 'auth.password_change', outcome: 'denied', userId, ip: ip ?? null });
    throw new PasswordChangeError('INVALID_CREDENTIALS');
  }

  /**
   * §10.2: checks the current password, applies the password rules, stores the new hash, and ends every
   * other session (security_version bump) in the same transaction. The check counts against the sign-in
   * throttle (§10.7) like sign-in and step-up do: a locked account is refused before the hash.
   * @param {{ userId: string, sessionId: string, current: string, next: string, ip?: string }} input
   * @throws {PasswordChangeError|import('./passwords.js').PasswordHashBusyError}
   */
  async function changePassword({ userId, sessionId, current, next, ip }) {
    const verdict = await throttle.checkSignIn({ ip, userId });
    if (!verdict.allowed) throw new PasswordChangeError('RATE_LIMITED', [], verdict.retryAfter);
    const row = await sys.system('auth', async (q) => (await q.query(`select u.email, pc.phc from app.users u
      left join app.password_credentials pc on pc.user_id = u.id where u.id = $1 and u.status = 'active'`, [userId])).rows[0]);
    const good = await hasher.verify(row?.phc ?? '', current);
    if (!row?.phc || !good) return refusePassword(userId, ip);
    await throttle.recordSuccess({ userId });
    const policy = checkPasswordPolicy(next, { email: row.email });
    if (!policy.ok) throw new PasswordChangeError('WEAK_PASSWORD', policy.problems);
    const phc = await hasher.hash(next);
    await sys.system('auth', async (q) => {
      await q.query('update app.password_credentials set phc = $2, changed_at = now(), must_change = false where user_id = $1', [userId, phc]);
      await sessions.endOthers(userId, { keepSessionId: sessionId, reason: 'password_changed' }, q);
    });
    await notify({ kind: 'password_changed', userId });
  }

  /**
   * The user's platform staff scope for can() (spec §8.3), or undefined when they are not staff.
   * @param {string} userId
   * @returns {Promise<import('../policy/platform.js').StaffScope|undefined>}
   */
  const staffScope = (userId) => sys.system('auth', async (q) => {
    const s = (await q.query(`select ps.org_scope, r.key, r.id from app.platform_staff ps join app.roles r
      on r.id = ps.platform_role_id where ps.user_id = $1 and ps.revoked_at is null`, [userId])).rows[0];
    if (!s) return undefined;
    const perms = (await q.query('select permission from app.role_permissions where role_id = $1', [s.id])).rows;
    const orgs = (await q.query('select org_id, include_children from app.platform_staff_orgs where user_id = $1', [userId])).rows;
    return Object.freeze({
      roleKey: s.key, platformPerms: frozenSet(perms.map((p) => p.permission)), orgScope: s.org_scope,
      orgs: frozenMap(orgs.map((o) => [o.org_id, o.include_children === true])),
    });
  });

  /**
   * The live support session a staff member's auth session is linked to, in the shape can() reads as
   * principal.support (platform/support-sessions.js), or null when it has ended or expired.
   * @param {string|null} supportSessionId @param {number} at
   */
  const supportOf = (supportSessionId, at) => (supportSessionId
    ? sys.system('auth', (q) => readSupport(q, supportSessionId, at)) : Promise.resolve(null));

  /**
   * The org's latest break-glass entry for its own people's notice (§11.6), or null.
   * @param {string} orgId @param {number} at
   */
  const breakGlassOf = (orgId, at) => sys.system('auth', (q) => readBreakGlassNotice(q, orgId, at));

  /**
   * Emails the user about an event on their account (the identity services' notify): 10 failed sign-ins or
   * step-ups in a row, a password change. The mail is composed (encrypted) outside the transaction that
   * writes it, as PGlite has one connection. Unknown kinds, and users without an email, send nothing.
   * @param {{ kind: string, userId: string }} event
   */
  const notice = async ({ kind, userId }) => {
    const template = NOTICE_TEMPLATES[kind];
    if (!template || !outbox) return;
    const email = await sys.system('auth', async (q) => (await q.query(
      "select email::text as email from app.users where id = $1 and status = 'active'", [userId])).rows[0]?.email ?? null);
    if (!email) return;
    const mail = await outbox.compose({ to: email, template, params: {} });
    await sys.system('auth', (q) => outbox.enqueue(q, mail));
  };

  return Object.freeze({ me, closedOrgOf, updateProfile, changePassword, staffScope, supportOf, breakGlassOf, notice });
}
