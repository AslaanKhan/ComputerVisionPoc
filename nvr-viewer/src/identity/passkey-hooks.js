// The passkey hooks identity lane A's routes take through createIdentity's `extend` (src/identity/index.js):
//   passkeyStepUp({ userId, webauthn, ip }) -> boolean        step-up-routes.js: a passkey confirms it's you
//   passkeyMfa({ mfaToken, webauthn, ip, userAgent })         auth-mfa-routes.js: a passkey as the second step
//     -> { token, session, userId }, or MfaError (MFA_EXPIRED, INVALID_CODE) as completeSignIn answers
// The assertion's challenge comes from POST /api/auth/passkey/options (webauthn.js authenticationOptions).
// The pending sign-in is the 'mfa_pending' challenge sign-in.js wrote: each try counts an attempt (5 at
// most), and it is spent in the same transaction that makes the session (amr pwd + webauthn).
import { createHash } from 'node:crypto';
import { MfaError, firstStepOf } from './mfa.js';
import { MFA_MAX_ATTEMPTS, NO_AUDIT } from './sign-in.js';
import { PasskeyError } from './webauthn.js';

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest();

/**
 * @param {{ sys: import('../db/tx.js').SystemDb,             // systemFor('src/identity/passkey-hooks.js')
 *   passkeys: { authenticate: (input: { response: object, userId?: string|null }) => Promise<{ userId: string }> },
 *   sessions: { create: Function }, audit?: import('./sign-in.js').AuditSink, now?: () => number }} deps
 */
export function createPasskeyHooks({ sys, passkeys, sessions, audit = NO_AUDIT, now = Date.now }) {
  if (!sys || typeof sys.system !== 'function') throw new TypeError('the passkey hooks need the system capability');
  const auth = (fn) => sys.system('auth', fn);

  /** The assertion verified for this user, or false (a PasskeyError is a "no", anything else is thrown). */
  const verifiedFor = async (userId, webauthn) => {
    try {
      return (await passkeys.authenticate({ response: webauthn, userId })).userId === userId;
    } catch (err) {
      if (err instanceof PasskeyError) return false;
      throw err;
    }
  };

  /** @param {{ userId: string, webauthn: object, ip?: string }} input @returns {Promise<boolean>} */
  const passkeyStepUp = async ({ userId, webauthn, ip }) => {
    const ok = await verifiedFor(userId, webauthn);
    await audit.write({ action: 'auth.step_up', outcome: ok ? 'allowed' : 'denied', userId, method: 'passkey', ip: ip ?? null });
    return ok;
  };

  const takeAttempt = (mfaToken) => auth(async (q) => (await q.query(`update app.auth_challenges set attempts = attempts + 1
    where token_hash = $1 and kind = 'mfa_pending' and used_at is null and expires_at > $2 and attempts < $3
    returning id, user_id, attempts, challenge`, [sha256(mfaToken), new Date(now()), MFA_MAX_ATTEMPTS])).rows[0] ?? null);

  /**
   * @param {{ mfaToken: string|null, webauthn: object, ip?: string, userAgent?: string }} input
   * @returns {Promise<{ token: string, session: import('./sessions.js').Session, userId: string }>}
   */
  const passkeyMfa = async ({ mfaToken, webauthn, ip, userAgent }) => {
    const challenge = typeof mfaToken === 'string' && mfaToken ? await takeAttempt(mfaToken) : null;
    if (!challenge) throw new MfaError('MFA_EXPIRED');
    const userId = challenge.user_id;
    if (!(await verifiedFor(userId, webauthn))) {
      await audit.write({ action: 'auth.mfa', outcome: 'denied', userId, method: 'passkey', ip: ip ?? null });
      throw new MfaError(challenge.attempts >= MFA_MAX_ATTEMPTS ? 'MFA_EXPIRED' : 'INVALID_CODE');
    }
    const amr = [firstStepOf(challenge), 'webauthn'];
    const made = await auth(async (q) => {
      const spent = await q.query('update app.auth_challenges set used_at = $2 where id = $1 and used_at is null', [challenge.id, new Date(now())]);
      if (!spent.rowCount) throw new MfaError('MFA_EXPIRED');
      await q.query('update app.users set last_sign_in_at = $2 where id = $1', [userId, new Date(now())]);
      return sessions.create({ userId, amr, ip, userAgent }, q);
    });
    await audit.write({ action: 'auth.sign_in', outcome: 'allowed', userId, ip: ip ?? null, amr });
    return { ...made, userId };
  };

  return Object.freeze({ passkeyStepUp, passkeyMfa });
}
