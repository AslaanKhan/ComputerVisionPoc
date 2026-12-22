// Password sign-in (user-management spec §10.3, ASVS V2.2). Order of work:
//   1. look the user up by email (db.system('auth'));
//   2. ask the throttle (it counts the attempt against the email; an unknown email gets a stand-in lock
//      that looks the same as a real one) -> 'rate_limited';
//   3. verify the password: against the stored hash, or against a dummy hash when there is no usable
//      account, so the answer takes as long either way -> 'invalid' on any failure, never saying which
//      part was wrong;
//   4. a second factor is needed when the user has TOTP or passkeys: an mfa_pending challenge (5 min,
//      5 attempts) is made and its token goes in the __Host-nvr_mfa cookie -> 'mfa';
//      an org of theirs requires 2FA (or they are platform staff) and they have none: a limited 'setup'
//      session that may only set up TOTP (mfa.js promotes it once TOTP is confirmed) -> 'mfa_setup';
//      otherwise a new session -> 'done'.
// PASSWORD_HASH_BUSY (too many hashes waiting) is thrown through: the route answers 503.
// Audit is a stub until T3.11: `audit.write(event)` gets no email, password or token.
import { createHash, randomBytes } from 'node:crypto';
import { normalizeEmail } from './throttle.js';

/** The mfa_pending challenge lives 5 minutes and allows 5 codes (§10.3, §10.7). */
export const MFA_CHALLENGE_MS = 5 * 60e3;
export const MFA_MAX_ATTEMPTS = 5;
const MAX_EMAIL = 254;

/** @param {string} token */
const sha256 = (token) => createHash('sha256').update(token, 'utf8').digest();

/**
 * @typedef {{ status: 'rate_limited', retryAfter: number }
 *   | { status: 'invalid' }
 *   | { status: 'done', token: string, session: import('./sessions.js').Session, userId: string }
 *   | { status: 'mfa', mfaToken: string, methods: string[], userId: string }
 *   | { status: 'mfa_setup', token: string, session: import('./sessions.js').Session, userId: string }
 *   | { status: 'sso_required' }} SignInResult
 * @typedef {{ write: (event: Record<string, unknown>) => Promise<void>|void }} AuditSink
 */

/** An audit sink that drops everything (until T3.11). @type {AuditSink} */
export const NO_AUDIT = Object.freeze({ write: () => {} });

/**
 * What a user has for a second factor, and whether one is required: an org of theirs requires 2FA, or they
 * are platform staff (staff always use a second factor; security review).
 * @param {import('../db/tx.js').Queryable} q @param {string} userId
 */
export async function secondFactors(q, userId) {
  const { rows: [row] } = await q.query(`select
      exists (select 1 from app.totp_credentials where user_id = $1 and confirmed_at is not null) as totp,
      (select count(*)::int from app.webauthn_credentials where user_id = $1) as passkeys,
      exists (select 1 from app.recovery_codes where user_id = $1 and used_at is null) as recovery,
      (exists (select 1 from app.memberships m join app.orgs o on o.id = m.org_id
               where m.user_id = $1 and m.status = 'active' and o.status = 'active'
                 and (o.security->>'require2fa') = 'true')
        or exists (select 1 from app.platform_staff ps where ps.user_id = $1 and ps.revoked_at is null)
        or exists (select 1 from app.users u where u.id = $1 and u.is_platform_staff)) as required`, [userId]);
  return Object.freeze({ totp: row.totp, passkeys: row.passkeys, recovery: row.recovery, required: row.required });
}

/**
 * The second-factor methods a challenge offers.
 * @param {{ totp: boolean, passkeys: number, recovery: boolean }} f @param {boolean} passkeysOn
 */
export function mfaMethods(f, passkeysOn) {
  return [...(f.totp ? ['totp'] : []), ...(f.recovery ? ['recovery'] : []), ...(passkeysOn && f.passkeys > 0 ? ['passkey'] : [])];
}

/**
 * @param {{ sys: import('../db/tx.js').SystemDb, sessions: ReturnType<typeof import('./sessions.js').createSessions>,
 *   throttle: ReturnType<typeof import('./throttle.js').createThrottle>,
 *   hasher: { verify: (phc: string, pw: string) => Promise<boolean>, hash: (pw: string) => Promise<string>, needsRehash: (phc: string) => boolean },
 *   passkeysOn?: () => boolean, audit?: AuditSink,
 *   notify?: (event: { kind: 'sign_in_failures', userId: string }) => Promise<void>|void,
 *   now?: () => number }} deps  sys: the capability of 'src/identity/sign-in.js'
 */
export function createSignIn({
  sys, sessions, throttle, hasher, passkeysOn = () => false, audit = NO_AUDIT, notify = () => {}, now = Date.now,
  ssoRequiredFor = async () => false,
}) {
  if (!sys || typeof sys.system !== 'function') throw new TypeError('sign-in needs the system capability');

  const findAccount = (email) => sys.system('auth', async (q) => (await q.query(`select u.id, u.status, pc.phc
    from app.users u left join app.password_credentials pc on pc.user_id = u.id where u.email = $1`, [email])).rows[0] ?? null);

  /** Records a failure (and the 10th-failure email) and answers 'invalid'. */
  async function refuse({ ip, email, userId }) {
    const { notifyOwner } = await throttle.recordFailure({ ip, email, userId });
    if (notifyOwner && userId) await notify({ kind: 'sign_in_failures', userId });
    await audit.write({ action: 'auth.sign_in', outcome: 'denied', userId: userId ?? null, ip: ip ?? null });
    return /** @type {SignInResult} */ ({ status: 'invalid' });
  }

  /** After the password: the challenge, the setup session or the session. */
  const afterPassword = (userId, { ip, userAgent }) => sys.system('auth', async (q) => {
    const factors = await secondFactors(q, userId);
    const methods = mfaMethods(factors, passkeysOn());
    if (methods.includes('totp') || methods.includes('passkey')) {
      const mfaToken = randomBytes(32).toString('base64url');
      await q.query(`insert into app.auth_challenges (kind, user_id, token_hash, expires_at)
        values ('mfa_pending', $1, $2, $3)`, [userId, sha256(mfaToken), new Date(now() + MFA_CHALLENGE_MS)]);
      return /** @type {SignInResult} */ ({ status: 'mfa', mfaToken, methods, userId });
    }
    const kind = factors.required ? 'setup' : 'user';
    const { token, session } = await sessions.create({ userId, amr: ['pwd'], kind, ip, userAgent }, q);
    if (kind === 'user') await q.query('update app.users set last_sign_in_at = $2 where id = $1', [userId, new Date(now())]);
    return /** @type {SignInResult} */ ({ status: kind === 'user' ? 'done' : 'mfa_setup', token, session, userId });
  });

  /** Replaces a hash made with weaker parameters (V2.4); a failure here never fails the sign-in. */
  async function upgradeHash(userId, phc, password) {
    if (!hasher.needsRehash(phc)) return;
    const next = await hasher.hash(password).catch(() => null);
    if (next) await sys.system('auth', (q) => q.query('update app.password_credentials set phc = $2 where user_id = $1 and phc = $3', [userId, next, phc]));
  }

  /**
   * @param {{ email: string, password: string, ip?: string, userAgent?: string }} input  validated by the route
   * @returns {Promise<SignInResult>}
   * @throws {import('./passwords.js').PasswordHashBusyError} when hashing is saturated (answer 503)
   */
  async function signIn({ email: rawEmail, password, ip, userAgent }) {
    const email = normalizeEmail(rawEmail).slice(0, MAX_EMAIL);
    const account = email ? await findAccount(email) : null;
    const usable = account && account.status === 'active' && typeof account.phc === 'string' ? account : null;
    const verdict = await throttle.checkSignIn({ ip, email: email || undefined, userId: usable?.id ?? null });
    if (!verdict.allowed) return { status: 'rate_limited', retryAfter: verdict.retryAfter };
    // No usable account: the same hashing work as a real check (passwords.js hashes a dummy for '').
    const good = await hasher.verify(usable?.phc ?? '', password);
    if (!usable || !good) return refuse({ ip, email: email || undefined, userId: usable?.id ?? null });
    await upgradeHash(usable.id, usable.phc, password);
    // security.sso (lane B, oidc.js): told only after the right password, so it says nothing about the account.
    if (await ssoRequiredFor(usable.id)) {
      await audit.write({ action: 'auth.sign_in', outcome: 'denied', userId: usable.id, ip: ip ?? null, reason: 'sso_required' });
      return /** @type {SignInResult} */ ({ status: 'sso_required' });
    }
    const result = await afterPassword(usable.id, { ip, userAgent });
    if (result.status !== 'mfa') await throttle.recordSuccess({ userId: usable.id });
    await audit.write({ action: 'auth.sign_in', outcome: result.status === 'done' ? 'allowed' : result.status, userId: usable.id, ip: ip ?? null });
    return result;
  }

  return Object.freeze({ signIn });
}
