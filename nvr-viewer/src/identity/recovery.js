// Account recovery and email changes (spec §10.1, §10.2, §10.10):
//   - forgot(): always "sent". When the address has an active account, a reset link (30 minutes, single
//     use) goes to the outbox. Silently limited to 3 an hour per address and 20 an hour per client IP.
//     The work is the same whether or not the account exists (the email is composed either way).
//   - reset(): spends the token, sets the password, bumps security_version (every session ends), clears
//     the sign-in lock, emails "your password was changed". It never signs anyone in.
//   - requestEmailChange(): a link (24 hours) to the NEW address; the account keeps its old address
//     until the link is opened. Always "sent", even when the address is taken (no enumeration).
//   - verifyEmail(): spends a change_email (or verify_email) token; for a change, moves the account to
//     the new address and tells the old one.
//   - issueResetLink(): for an admin to hand a reset link over by hand, while there is no email provider.
//     Audited; the link is returned to the caller only, never logged or stored (only its hash is).
// Tokens are 32 random bytes (base64url) in the link's fragment; the database keeps sha256(token).
// A spent, expired or unknown token is one answer: TOKEN_INVALID.
//
// Every read and write uses db.system('auth') (SYSTEM_CALLERS: src/identity/recovery.js). Emails are
// composed before the transaction that enqueues them (see email/outbox.js, PGlite's one connection).
import { createHash, randomBytes } from 'node:crypto';
import { checkPasswordPolicy } from './password-policy.js';
import { hashPassword } from './passwords.js';
import { emailSubject, ipSubject } from './throttle.js';
import { tokenLink } from './email/links.js';
import { NO_AUDIT } from './sign-in.js';

const MIN = 60_000;
export const RESET_MS = 30 * MIN;
export const VERIFY_MS = 24 * 60 * MIN;
/** An admin-issued reset link is handed over by hand (chat, phone), so it lives longer than an emailed one. */
export const ADMIN_RESET_MS = 24 * 60 * MIN;
const HOUR = 60 * MIN;
export const RECOVERY_LIMITS = Object.freeze({ perEmail: 3, perIp: 20, perUser: 3, windowMs: HOUR });
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A refusal with a stable code: TOKEN_INVALID, WEAK_PASSWORD (details: policy problems), NOT_FOUND, or
 * MEMBER_ELSEWHERE (an org admin's link for someone other orgs, or the platform, also rely on).
 */
export class RecoveryError extends Error {
  /** @param {'TOKEN_INVALID'|'WEAK_PASSWORD'|'NOT_FOUND'|'MEMBER_ELSEWHERE'} code @param {string} message @param {string[]} [details] */
  constructor(code, message, details) {
    super(message);
    this.name = 'RecoveryError';
    this.code = code;
    if (details) this.details = details;
  }
}

const invalidToken = () => new RecoveryError('TOKEN_INVALID', 'This link has expired or was already used.');
const newToken = () => randomBytes(32).toString('base64url');
const hashOf = (token) => createHash('sha256').update(token, 'utf8').digest();
const iso = (t) => new Date(t).toISOString();

/** Marks a user's unspent tokens of one purpose as spent, so only the newest link works. */
const killTokens = (q, userId, purpose, at) => q.query(
  'update app.email_tokens set used_at = $3::timestamptz where user_id = $1 and purpose = $2 and used_at is null',
  [userId, purpose, iso(at)],
);

const insertToken = (q, { userId, purpose, token, expiresAt, newEmail = null }) => q.query(
  `insert into app.email_tokens (user_id, purpose, token_hash, new_email, expires_at)
    values ($1, $2, $3, $4, $5::timestamptz)`, [userId, purpose, hashOf(token), newEmail, iso(expiresAt)],
);

/** The live token row (with its user), without spending it. */
const peekToken = async (q, token, purposes, at) => (await q.query(
  `select t.id, t.purpose, t.user_id, t.new_email::text as new_email, u.email::text as email
    from app.email_tokens t join app.users u on u.id = t.user_id
    where t.token_hash = $1 and t.purpose = any($2::text[]) and t.used_at is null and t.expires_at > $3::timestamptz
      and u.status in ('active', 'pending')`, [hashOf(token), purposes, iso(at)],
)).rows[0] ?? null;

/** Spends a token once: true only for the caller that spent it. */
const spendToken = async (q, id, at) => (await q.query(
  'update app.email_tokens set used_at = $2::timestamptz where id = $1 and used_at is null and expires_at > $2::timestamptz',
  [id, iso(at)],
)).rowCount === 1;

/**
 * @param {{
 *   sys: import('../db/tx.js').SystemDb,            // systemFor('src/identity/recovery.js')
 *   outbox: { compose: Function, enqueue: Function },
 *   throttle: { hitAll: Function, recordSuccess: Function },
 *   sessions: { endOthers: (userId: string, opts: object, q: object) => Promise<number> },
 *   publicUrl: string,
 *   hasher?: { hash: (password: string) => Promise<string> },
 *   audit?: import('./sign-in.js').AuditSink,
 *   now?: () => number,
 * }} deps  audit: the no-op sink until the audit log (T3.11); events never carry tokens or links
 */
export function createRecovery({ sys, outbox, throttle, sessions, publicUrl, hasher = { hash: hashPassword }, audit = NO_AUDIT, now = Date.now }) {
  if (!sys || typeof sys.system !== 'function') throw new TypeError('recovery needs the system capability');
  tokenLink(publicUrl, 'reset', 'x'.repeat(43)); // checks the public URL at start
  const auth = (fn) => sys.system('auth', fn);

  /** Silently limited: false means "say sent, do nothing". */
  const withinLimits = async (rules) => (await throttle.hitAll(rules)).allowed;
  const hourly = (key, limit) => ({ key, limit, windowMs: RECOVERY_LIMITS.windowMs });

  /** @param {{ email: string, ip?: string }} input @returns {Promise<{ sent: true }>} */
  const forgot = async ({ email, ip }) => {
    const allowed = await withinLimits([
      hourly(`forgot:${emailSubject(email)}`, RECOVERY_LIMITS.perEmail),
      hourly(`forgot:${ipSubject(ip)}`, RECOVERY_LIMITS.perIp),
    ]);
    if (!allowed) return { sent: true };
    const token = newToken();
    const mail = await outbox.compose({ to: email, template: 'reset_password', params: { link: tokenLink(publicUrl, 'reset', token), minutes: RESET_MS / MIN } });
    const at = now();
    await auth(async (q) => {
      const user = (await q.query("select id from app.users where email = $1 and status = 'active'", [email])).rows[0];
      if (!user) return;
      await killTokens(q, user.id, 'reset_password', at);
      await insertToken(q, { userId: user.id, purpose: 'reset_password', token, expiresAt: at + RESET_MS });
      await outbox.enqueue(q, mail);
    });
    return { sent: true };
  };

  /**
   * @param {{ token: string, password: string, ip?: string }} input
   * @returns {Promise<{ userId: string }>}
   * @throws {RecoveryError} TOKEN_INVALID, or WEAK_PASSWORD with the policy problems
   */
  const reset = async ({ token, password, ip }) => {
    if (typeof token !== 'string' || !TOKEN.test(token)) throw invalidToken();
    const found = await auth((q) => peekToken(q, token, ['reset_password'], now()));
    if (!found) throw invalidToken();
    const policy = checkPasswordPolicy(password, { email: found.email });
    if (!policy.ok) throw new RecoveryError('WEAK_PASSWORD', 'Choose a stronger password.', policy.problems);
    const phc = await hasher.hash(password);
    const notice = await outbox.compose({ to: found.email, template: 'password_changed', params: {} });
    await auth(async (q) => {
      const at = now();
      if (!(await spendToken(q, found.id, at))) throw invalidToken();
      await q.query(`insert into app.password_credentials (user_id, phc, changed_at, must_change)
        values ($1, $2, $3::timestamptz, false)
        on conflict (user_id) do update set phc = excluded.phc, changed_at = excluded.changed_at, must_change = false`,
      [found.user_id, phc, iso(at)]);
      await killTokens(q, found.user_id, 'reset_password', at);
      await sessions.endOthers(found.user_id, { reason: 'password_reset' }, q);
      await outbox.enqueue(q, notice);
    });
    await throttle.recordSuccess({ userId: found.user_id });
    await audit.write({ action: 'auth.password_reset', actorUserId: found.user_id, targetUserId: found.user_id, ip });
    return { userId: found.user_id };
  };

  /** @param {{ userId: string, newEmail: string, ip?: string }} input @returns {Promise<{ sent: true }>} */
  const requestEmailChange = async ({ userId, newEmail, ip }) => {
    if (typeof userId !== 'string' || !UUID.test(userId)) throw new TypeError('a user id is a uuid');
    const allowed = await withinLimits([
      hourly(`email-change:${userId}`, RECOVERY_LIMITS.perUser),
      hourly(`email-change:${ipSubject(ip)}`, RECOVERY_LIMITS.perIp),
    ]);
    if (!allowed) return { sent: true };
    const token = newToken();
    const mail = await outbox.compose({ to: newEmail, template: 'verify_email', params: { link: tokenLink(publicUrl, 'verify-email', token), hours: VERIFY_MS / HOUR } });
    const at = now();
    const asked = await auth(async (q) => {
      const { rows: [user] } = await q.query(`select id, (email = $2::citext) as same,
          exists (select 1 from app.users o where o.email = $2::citext and o.id <> $1) as taken
        from app.users where id = $1 and status = 'active'`, [userId, newEmail]);
      if (!user || user.same || user.taken) return false;
      await killTokens(q, userId, 'change_email', at);
      await insertToken(q, { userId, purpose: 'change_email', token, expiresAt: at + VERIFY_MS, newEmail });
      await outbox.enqueue(q, mail);
      return true;
    });
    if (asked) await audit.write({ action: 'auth.email_change_requested', actorUserId: userId, targetUserId: userId, ip });
    return { sent: true };
  };

  /** Moves the account to the new address (or marks the address verified), in q. */
  const applyVerified = async (q, found, at) => {
    if (found.purpose === 'change_email') {
      const { rows: [{ taken }] } = await q.query(
        'select exists (select 1 from app.users where email = $1::citext and id <> $2) as taken', [found.new_email, found.user_id],
      );
      if (taken) throw invalidToken();
      await killTokens(q, found.user_id, 'change_email', at);
    }
    await q.query(`update app.users set email = coalesce($2::citext, email), email_verified_at = $3::timestamptz,
        status = case when status = 'pending' then 'active' else status end
      where id = $1`, [found.user_id, found.purpose === 'change_email' ? found.new_email : null, iso(at)]);
  };

  /**
   * @param {{ token: string, ip?: string }} input
   * @returns {Promise<{ verified: true }>} @throws {RecoveryError} TOKEN_INVALID
   */
  const verifyEmail = async ({ token, ip }) => {
    if (typeof token !== 'string' || !TOKEN.test(token)) throw invalidToken();
    const found = await auth((q) => peekToken(q, token, ['change_email', 'verify_email'], now()));
    if (!found) throw invalidToken();
    const notice = found.purpose === 'change_email'
      ? await outbox.compose({ to: found.email, template: 'email_changed', params: { newEmail: found.new_email } })
      : null;
    await auth(async (q) => {
      const at = now();
      if (!(await spendToken(q, found.id, at))) throw invalidToken();
      await applyVerified(q, found, at);
      if (notice) await outbox.enqueue(q, notice);
    });
    await audit.write({ action: found.purpose === 'change_email' ? 'auth.email_changed' : 'auth.email_verified', actorUserId: found.user_id, targetUserId: found.user_id, ip });
    return { verified: true };
  };

  /**
   * A reset link for an admin to hand over by hand. The CALLER checks that the admin may manage this
   * user (members.manage, rights within the admin's: M3/M4 member management). Earlier reset links of
   * the user stop working. The link is returned, never logged; the audit event has no link or token.
   * With onlyOrgId (an org admin asking), the user must be a member of that org and of no other, hold no
   * live grant of another org (shared with them by name), and not be platform staff: one org's admin must
   * not be able to take over an account other orgs rely on. Reading other orgs' grants is why this runs
   * through db.system('auth') (RLS would hide them).
   * @param {{ actorUserId: string, userId: string, ip?: string, onlyOrgId?: string }} input
   * @returns {Promise<{ link: string, expiresAt: number }>} @throws {RecoveryError} NOT_FOUND, MEMBER_ELSEWHERE
   */
  const issueResetLink = async ({ actorUserId, userId, ip, onlyOrgId }) => {
    if (typeof userId !== 'string' || !UUID.test(userId)) throw new RecoveryError('NOT_FOUND', 'No such member.');
    const token = newToken();
    const at = now();
    const expiresAt = at + ADMIN_RESET_MS;
    const made = await auth(async (q) => {
      const user = (await q.query(`select id, is_platform_staff,
          exists (select 1 from app.memberships m where m.user_id = u.id and m.org_id <> $2::uuid)
          or exists (select 1 from app.grants g where g.subject_user_id = u.id and g.org_id <> $2::uuid
            and g.revoked_at is null and (g.valid_until is null or g.valid_until > $3::timestamptz)) as elsewhere
        from app.users u where id = $1 and status = 'active'`, [userId, onlyOrgId ?? null, iso(at)])).rows[0];
      if (!user) return false;
      if (onlyOrgId && (user.elsewhere || user.is_platform_staff)) {
        throw new RecoveryError('MEMBER_ELSEWHERE', 'This person also uses other organisations. They can reset their own password from the sign-in page.');
      }
      await killTokens(q, userId, 'reset_password', at);
      await insertToken(q, { userId, purpose: 'reset_password', token, expiresAt });
      return true;
    });
    if (!made) throw new RecoveryError('NOT_FOUND', 'No such member.');
    await audit.write({ action: 'auth.reset_link_issued', actorUserId, targetUserId: userId, ip });
    return { link: tokenLink(publicUrl, 'reset', token), expiresAt };
  };

  return Object.freeze({ forgot, reset, requestEmailChange, verifyEmail, issueResetLink });
}
