// Step-up (user-management spec §10.6, §11.5): "confirm it's you" before a sensitive action. A step-up
// sets the session's auth_at to now, and its amr to the methods used, so can() sees a sign-in made within
// the last 10 minutes (isFreshAuth), and the passkey-only actions see how it was made.
//   - With TOTP on: the password and a TOTP code (amr pwd + otp; the code's time step is spent).
//   - Without a second factor: the password alone (amr pwd).
//   - A passkey (amr webauthn) is identity lane B's (auth-passkey-routes.js), through `passkeyStepUp`.
// Passkey-only actions (kill switches, staff changes, break-glass) accept the TOTP step-up instead while
// NVR_APP_PASSKEY_REQUIRED_STEPUP is off (the default until a domain exists: WebAuthn cannot run on a bare
// IP); see src/web/auth-mode.js and src/policy/platform.js (ctx.totpForPasskey).
// Attempts count against the sign-in throttle; every refusal is the same INVALID_CREDENTIALS.
import { NO_AUDIT, secondFactors } from './sign-in.js';

/** A refusal the route turns into an answer. */
export class StepUpError extends Error {
  /** @param {'INVALID_CREDENTIALS'|'RATE_LIMITED'} code @param {number} [retryAfter] seconds */
  constructor(code, retryAfter = 0) {
    super(code);
    this.name = 'StepUpError';
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

/**
 * @param {{ sys: import('../db/tx.js').SystemDb, sessions: ReturnType<typeof import('./sessions.js').createSessions>,
 *   throttle: ReturnType<typeof import('./throttle.js').createThrottle>,
 *   hasher: { verify: (phc: string, pw: string) => Promise<boolean> },
 *   mfa: { verifyTotp: (userId: string, code: string) => Promise<boolean> }|null,
 *   audit?: import('./sign-in.js').AuditSink,
 *   notify?: (event: { kind: 'sign_in_failures', userId: string }) => Promise<void>|void }} deps  sys: the capability of 'src/identity/step-up.js'
 */
export function createStepUp({ sys, sessions, throttle, hasher, mfa, audit = NO_AUDIT, notify = () => {} }) {
  if (!sys || typeof sys.system !== 'function') throw new TypeError('step-up needs the system capability');

  const readAccount = (userId) => sys.system('auth', async (q) => {
    const phc = (await q.query('select phc from app.password_credentials where user_id = $1', [userId])).rows[0]?.phc ?? null;
    return { phc, factors: await secondFactors(q, userId) };
  });

  /** Records the failure (telling the owner at the 10th, as sign-in does) and throws the one generic refusal. */
  async function refuse(userId, ip) {
    const { notifyOwner } = await throttle.recordFailure({ ip, userId });
    if (notifyOwner) await notify({ kind: 'sign_in_failures', userId });
    await audit.write({ action: 'auth.step_up', outcome: 'denied', userId, ip: ip ?? null });
    throw new StepUpError('INVALID_CREDENTIALS');
  }

  /**
   * @param {{ userId: string, sessionId: string, password?: string, code?: string, ip?: string }} input
   * @returns {Promise<{ authAt: number, amr: string[] }>}
   * @throws {StepUpError|import('./passwords.js').PasswordHashBusyError}
   */
  async function withPassword({ userId, sessionId, password, code, ip }) {
    const verdict = await throttle.checkSignIn({ ip, userId });
    if (!verdict.allowed) throw new StepUpError('RATE_LIMITED', verdict.retryAfter);
    const { phc, factors } = await readAccount(userId);
    // Always one hash, whatever is missing, so the refusals take the same time.
    const good = await hasher.verify(phc ?? '', typeof password === 'string' ? password : '');
    if (!phc || !good) return refuse(userId, ip);
    const needsCode = factors.totp;
    if (needsCode && !(mfa && typeof code === 'string' && await mfa.verifyTotp(userId, code))) return refuse(userId, ip);
    const amr = needsCode ? ['pwd', 'otp'] : ['pwd'];
    const authAt = await sessions.markStepUp(sessionId, amr);
    if (authAt === null) throw new StepUpError('INVALID_CREDENTIALS');
    await throttle.recordSuccess({ userId });
    await audit.write({ action: 'auth.step_up', outcome: 'allowed', userId, ip: ip ?? null, amr });
    return { authAt, amr };
  }

  /**
   * Records a passkey step-up that identity lane B has verified.
   * @param {{ userId: string, sessionId: string, ip?: string }} input
   */
  async function withPasskey({ userId, sessionId, ip }) {
    const authAt = await sessions.markStepUp(sessionId, ['webauthn']);
    if (authAt === null) throw new StepUpError('INVALID_CREDENTIALS');
    await audit.write({ action: 'auth.step_up', outcome: 'allowed', userId, ip: ip ?? null, amr: ['webauthn'] });
    return { authAt, amr: ['webauthn'] };
  }

  return Object.freeze({ withPassword, withPasskey });
}
