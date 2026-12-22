// Second factors (user-management spec §10.3, §10.4, §10.7): TOTP setup, confirm and removal, recovery
// codes, and finishing a sign-in that waits for its second factor (the mfa_pending challenge).
//
// The TOTP secret is encrypted with the platform org's data key (spec §3.6), bound to its row
// ("totp_credentials", the user id, "secret_ciphertext"). PGlite is one connection, so keys are loaded
// and values encrypted or decrypted OUTSIDE any transaction here (see org-keys.js).
//
// Replay guard (V2.8.4): a code is accepted only if its time step is greater than last_step, and the
// step is written in the same statement (`update … where last_step < $step`), so two requests racing
// with the same code cannot both win.
// A pending challenge lives 5 minutes and takes 5 codes; then it is dead and the sign-in starts again.
// Codes are throttled with the sign-in counters (throttle.js): failures count against the account.
import { createHash } from 'node:crypto';
import { matchTotp, newRecoveryCodes, newTotpSecret, recoveryCodeHash, totpUri } from './totp.js';
import { MFA_MAX_ATTEMPTS, NO_AUDIT, secondFactors } from './sign-in.js';

const PLACE = (userId) => ({ table: 'totp_credentials', rowId: userId, column: 'secret_ciphertext' });
const sha256 = (token) => createHash('sha256').update(token, 'utf8').digest();

/** A refusal the routes turn into an answer. */
/**
 * How a sign-in waiting for its second factor began, for the session's amr (spec §10.3): an mfa_pending row
 * keeps 'oidc' in its challenge column when a Google or Microsoft sign-in made it; a password one leaves it empty.
 * @param {{ challenge?: string|null }} row
 * @returns {'oidc'|'pwd'}
 */
export const firstStepOf = (row) => (row?.challenge === 'oidc' ? 'oidc' : 'pwd');

export class MfaError extends Error {
  /** @param {'NO_SETUP'|'ALREADY_SET_UP'|'INVALID_CODE'|'INVALID_RECOVERY_CODE'|'MFA_EXPIRED'|'MFA_REQUIRED'|'RATE_LIMITED'} code @param {number} [retryAfter] */
  constructor(code, retryAfter = 0) {
    super(code);
    this.name = 'MfaError';
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

/**
 * @param {{ sys: import('../db/tx.js').SystemDb, orgKeys: Pick<import('../crypto/org-keys.js').OrgKeys, 'encryptField'|'decryptField'>,
 *   sessions: ReturnType<typeof import('./sessions.js').createSessions>,
 *   throttle: ReturnType<typeof import('./throttle.js').createThrottle>,
 *   audit?: import('./sign-in.js').AuditSink, notify?: (event: { kind: string, userId: string }) => Promise<void>|void,
 *   now?: () => number }} deps  sys: the capability of 'src/identity/mfa.js'
 */
export function createMfa({ sys, orgKeys, sessions, throttle, audit = NO_AUDIT, notify = () => {}, now = Date.now }) {
  if (!sys || typeof sys.system !== 'function') throw new TypeError('2FA needs the system capability');
  const auth = (fn) => sys.system('auth', fn);
  let platformOrgId = null;

  /** The platform org's id (its data key encrypts TOTP secrets). */
  const platformOrg = async () => {
    if (!platformOrgId) {
      platformOrgId = await auth(async (q) => (await q.query("select id from app.orgs where kind = 'platform' order by created_at limit 1")).rows[0]?.id ?? null);
    }
    if (!platformOrgId) throw new Error('there is no platform org to encrypt 2FA secrets with');
    return platformOrgId;
  };

  /** The decrypted secret and state of a user's TOTP row, or null. */
  async function readTotp(userId) {
    const row = await auth(async (q) => (await q.query(`select secret_ciphertext, confirmed_at, last_step::text as last_step
      from app.totp_credentials where user_id = $1`, [userId])).rows[0]);
    if (!row) return null;
    const secret = (await orgKeys.decryptField(await platformOrg(), PLACE(userId), row.secret_ciphertext)).toString('utf8');
    return { secret, confirmed: Boolean(row.confirmed_at), lastStep: Number(row.last_step) };
  }

  /**
   * Starts (or restarts) TOTP setup: a new secret, stored encrypted and unconfirmed.
   * @param {string} userId @returns {Promise<{ uri: string, secret: string }>}
   */
  async function startTotp(userId) {
    const email = await auth(async (q) => {
      const confirmed = (await q.query('select 1 from app.totp_credentials where user_id = $1 and confirmed_at is not null', [userId])).rows.length > 0;
      if (confirmed) throw new MfaError('ALREADY_SET_UP');
      return (await q.query('select email from app.users where id = $1', [userId])).rows[0]?.email;
    });
    const secret = newTotpSecret();
    const blob = await orgKeys.encryptField(await platformOrg(), PLACE(userId), secret);
    await auth((q) => q.query(`insert into app.totp_credentials (user_id, secret_ciphertext, confirmed_at, last_step)
      values ($1, $2, null, 0) on conflict (user_id) do update set secret_ciphertext = excluded.secret_ciphertext, last_step = 0
      where app.totp_credentials.confirmed_at is null`, [userId, blob]));
    return { uri: totpUri(secret, email ?? 'account'), secret };
  }

  /** Replaces the user's recovery codes in `q`; returns the new codes (shown once). */
  async function replaceRecoveryCodes(q, userId) {
    const codes = newRecoveryCodes();
    await q.query('delete from app.recovery_codes where user_id = $1', [userId]);
    for (const code of codes) await q.query('insert into app.recovery_codes (user_id, code_hash) values ($1, $2)', [userId, recoveryCodeHash(code)]);
    return codes;
  }

  /**
   * Confirms setup with the first code: TOTP is on, 10 recovery codes are made, and every other session
   * of the user ends (security_version, spec §3.6).
   * @param {string} userId @param {string} code @param {{ keepSessionId?: string|null }} [opts]
   * @returns {Promise<string[]>} the recovery codes
   */
  async function confirmTotp(userId, code, { keepSessionId = null } = {}) {
    const totp = await readTotp(userId);
    if (!totp || totp.confirmed) throw new MfaError('NO_SETUP');
    const step = matchTotp(totp.secret, code, now());
    if (step === null) throw new MfaError('INVALID_CODE');
    const codes = await auth(async (q) => {
      const done = await q.query(`update app.totp_credentials set confirmed_at = $2, last_step = $3
        where user_id = $1 and confirmed_at is null`, [userId, new Date(now()), step]);
      if (!done.rowCount) throw new MfaError('NO_SETUP');
      const fresh = await replaceRecoveryCodes(q, userId);
      await sessions.endOthers(userId, { keepSessionId, reason: '2fa_changed' }, q);
      return fresh;
    });
    await audit.write({ action: 'auth.totp_enabled', userId });
    await notify({ kind: '2fa_changed', userId });
    return codes;
  }

  /**
   * Checks a TOTP code for a user with confirmed TOTP, and spends its time step (replay guard).
   * @param {string} userId @param {string} code @returns {Promise<boolean>}
   */
  async function verifyTotp(userId, code) {
    const totp = await readTotp(userId);
    if (!totp?.confirmed) return false;
    const step = matchTotp(totp.secret, code, now());
    if (step === null || step <= totp.lastStep) return false;
    return auth(async (q) => (await q.query(`update app.totp_credentials set last_step = $2
      where user_id = $1 and confirmed_at is not null and last_step < $2`, [userId, step])).rowCount === 1);
  }

  /** Spends one unused recovery code. @param {string} userId @param {string} code @returns {Promise<boolean>} */
  async function useRecoveryCode(userId, code) {
    const hash = recoveryCodeHash(code);
    if (!hash) return false;
    return auth(async (q) => (await q.query(`update app.recovery_codes set used_at = $3
      where id = (select id from app.recovery_codes where user_id = $1 and code_hash = $2 and used_at is null limit 1)`,
    [userId, hash, new Date(now())])).rowCount === 1);
  }

  /**
   * Removes TOTP and the recovery codes (the route requires a step-up first). Refused while an org of the
   * user requires 2FA and no passkey would remain. Every other session ends.
   * @param {string} userId @param {{ keepSessionId?: string|null }} [opts]
   */
  async function removeTotp(userId, { keepSessionId = null } = {}) {
    await auth(async (q) => {
      const f = await secondFactors(q, userId);
      if (f.required && f.passkeys === 0) throw new MfaError('MFA_REQUIRED');
      const gone = await q.query('delete from app.totp_credentials where user_id = $1', [userId]);
      if (!gone.rowCount) throw new MfaError('NO_SETUP');
      await q.query('delete from app.recovery_codes where user_id = $1', [userId]);
      await sessions.endOthers(userId, { keepSessionId, reason: '2fa_changed' }, q);
    });
    await audit.write({ action: 'auth.totp_removed', userId });
    await notify({ kind: '2fa_changed', userId });
  }

  /** A new set of recovery codes (the old ones stop working). Needs TOTP on. */
  const regenerateRecoveryCodes = (userId) => auth(async (q) => {
    const on = (await q.query('select 1 from app.totp_credentials where user_id = $1 and confirmed_at is not null', [userId])).rows.length > 0;
    if (!on) throw new MfaError('NO_SETUP');
    return replaceRecoveryCodes(q, userId);
  });

  /** The live pending challenge of a cookie token (and counts one attempt), or null. */
  const takeAttempt = (mfaToken) => auth(async (q) => (await q.query(`update app.auth_challenges set attempts = attempts + 1
    where token_hash = $1 and kind = 'mfa_pending' and used_at is null and expires_at > $2 and attempts < $3
    returning id, user_id, attempts, challenge`, [sha256(mfaToken), new Date(now()), MFA_MAX_ATTEMPTS])).rows[0] ?? null);

  /**
   * Finishes a sign-in waiting for its second factor.
   * @param {{ mfaToken: string|null, code?: string, recoveryCode?: string, ip?: string, userAgent?: string }} input
   * @returns {Promise<{ token: string, session: import('./sessions.js').Session, userId: string }>}
   * @throws {MfaError} MFA_EXPIRED (no live challenge, or its last attempt failed), INVALID_CODE (an app code),
   *   INVALID_RECOVERY_CODE (a recovery code), RATE_LIMITED
   */
  async function completeSignIn({ mfaToken, code, recoveryCode, ip, userAgent }) {
    const challenge = mfaToken ? await takeAttempt(mfaToken) : null;
    if (!challenge) throw new MfaError('MFA_EXPIRED');
    const userId = challenge.user_id;
    const verdict = await throttle.checkSignIn({ ip, userId });
    if (!verdict.allowed) throw new MfaError('RATE_LIMITED', verdict.retryAfter);
    const good = recoveryCode !== undefined ? await useRecoveryCode(userId, recoveryCode) : await verifyTotp(userId, code ?? '');
    if (!good) {
      await throttle.recordFailure({ ip, userId });
      await audit.write({ action: 'auth.mfa', outcome: 'denied', userId, ip: ip ?? null });
      const wrong = recoveryCode !== undefined ? 'INVALID_RECOVERY_CODE' : 'INVALID_CODE';
      throw new MfaError(challenge.attempts >= MFA_MAX_ATTEMPTS ? 'MFA_EXPIRED' : wrong);
    }
    const amr = [firstStepOf(challenge), recoveryCode !== undefined ? 'recovery' : 'otp'];
    const made = await auth(async (q) => {
      const spent = await q.query('update app.auth_challenges set used_at = $2 where id = $1 and used_at is null', [challenge.id, new Date(now())]);
      if (!spent.rowCount) throw new MfaError('MFA_EXPIRED');
      await q.query('update app.users set last_sign_in_at = $2 where id = $1', [userId, new Date(now())]);
      return sessions.create({ userId, amr, ip, userAgent }, q);
    });
    await throttle.recordSuccess({ userId });
    await audit.write({ action: 'auth.sign_in', outcome: 'allowed', userId, ip: ip ?? null, amr });
    return { ...made, userId };
  }

  return Object.freeze({
    startTotp, confirmTotp, verifyTotp, useRecoveryCode, removeTotp, regenerateRecoveryCodes, completeSignIn,
  });
}
