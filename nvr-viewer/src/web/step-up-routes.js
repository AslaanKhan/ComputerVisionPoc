// POST /api/auth/step-up (user-management spec §10.6, §12.1): {password, code?} or {webauthn} -> {authAt}.
// Signed-in users only. 401 INVALID_CREDENTIALS (never says which part) | 429 RATE_LIMITED + Retry-After |
// 503 PASSWORD_HASH_BUSY. The UI's re-auth dialog calls it on 401 STEP_UP_REQUIRED, then retries once.
import { z } from 'zod';
import { fail, ok } from './http-utils.js';
import { SIGNED_IN } from './access-constants.js';
import { StepUpError } from '../identity/step-up.js';
import { busyAware, parseBody, rateLimited, requireOrigin, userOnly } from './auth-http.js';

const StepUpBody = z.union([
  z.object({ password: z.string().max(1024), code: z.string().max(32).optional() }).strict(),
  z.object({ webauthn: z.record(z.string(), z.unknown()) }).strict(),
]);

/**
 * @typedef {{ stepUp: ReturnType<typeof import('../identity/step-up.js').createStepUp>,
 *   passkeyStepUp?: ((input: { userId: string, webauthn: object, ip: string }) => Promise<boolean>)|null }} StepUpRouteDeps
 *   passkeyStepUp: identity lane B's check of a passkey assertion for this user (true when it verifies)
 */

/**
 * @param {StepUpRouteDeps} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function stepUpRoutes({ stepUp, passkeyStepUp = null }) {
  const handler = busyAware(async ({ req, res, context }) => {
    if (!requireOrigin(req, res)) return;
    const body = await parseBody(req, res, StepUpBody);
    if (!body) return;
    const { userId, sessionId } = context.principal;
    try {
      let done;
      if ('webauthn' in body) {
        const verified = passkeyStepUp ? await passkeyStepUp({ userId, webauthn: body.webauthn, ip: context.ip }) : false;
        if (!verified) throw new StepUpError('INVALID_CREDENTIALS');
        done = await stepUp.withPasskey({ userId, sessionId, ip: context.ip });
      } else {
        done = await stepUp.withPassword({ userId, sessionId, ...body, ip: context.ip });
      }
      return ok(res, { authAt: new Date(done.authAt).toISOString() });
    } catch (err) {
      if (!(err instanceof StepUpError)) throw err;
      if (err.code === 'RATE_LIMITED') return rateLimited(res, err.retryAfter);
      return fail(res, 401, "That didn't match. Check your password and code, then try again.", { code: 'INVALID_CREDENTIALS' });
    }
  });
  return userOnly([{ method: 'POST', pattern: /^\/api\/auth\/step-up$/, access: SIGNED_IN, handler }]);
}
