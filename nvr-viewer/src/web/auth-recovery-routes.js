// Forgot and reset password, verify email, change email (spec §12.1, §10.2). Forgot and change email
// always answer 202 {sent: true}, whether or not anything was sent. A bad, used or expired link is
// 400 TOKEN_INVALID. Opening links is limited per client IP (30 per 15 minutes), which is plenty for
// people and makes guessing pointless on top of 256-bit tokens.
import { z } from 'zod';
import { fail, ok } from './http-utils.js';
import { PUBLIC, SIGNED_IN_SELF } from './access-constants.js';
import { busyAware, parseBody, rateLimitedFor, requireOrigin } from './auth-http.js';
import { userOr401, WEAK_TEXT } from './auth-route-kit.js';
import { RecoveryError } from '../identity/recovery.js';
import { ipSubject } from '../identity/throttle.js';

const email = z.email().max(254);
const token = z.string().min(1).max(256);
const FORGOT = z.object({ email }).strict();
const RESET = z.object({ token, password: z.string().min(1).max(1024) }).strict();
const VERIFY = z.object({ token }).strict();
const CHANGE_EMAIL = z.object({ newEmail: email }).strict();
export const LINK_LIMIT = Object.freeze({ limit: 30, windowMs: 15 * 60_000 });

/** Answers a RecoveryError; rethrows anything else. */
function sendError(res, err) {
  if (!(err instanceof RecoveryError)) throw err;
  if (err.code === 'WEAK_PASSWORD') {
    // §12.9: a password the rules refuse is VALIDATION, with the rules it broke in details.problems.
    const problems = [...(err.details ?? [])];
    return fail(res, 400, WEAK_TEXT[problems[0]] ?? 'Choose a stronger password.', { code: 'VALIDATION', details: { problems } });
  }
  return fail(res, err.code === 'NOT_FOUND' ? 404 : 400, err.message, { code: err.code });
}

/**
 * @param {{
 *   recovery: ReturnType<typeof import('../identity/recovery.js').createRecovery>,
 *   throttle: ReturnType<typeof import('../identity/throttle.js').createThrottle>,
 * }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function authRecoveryRoutes({ recovery, throttle }) {
  /** False after answering 429 when this address has opened too many links. */
  const linkAllowed = async (res, ip) => {
    const verdict = await throttle.hit({ key: `link-open:${ipSubject(ip)}`, ...LINK_LIMIT });
    if (!verdict.allowed) rateLimitedFor(res, verdict);
    return verdict.allowed;
  };

  return [
    {
      method: 'POST', pattern: /^\/api\/auth\/forgot$/, access: PUBLIC,
      handler: async ({ req, res, context }) => {
        if (!requireOrigin(req, res)) return;
        const body = await parseBody(req, res, FORGOT);
        if (!body) return;
        await recovery.forgot({ email: body.email, ip: context?.ip });
        ok(res, { sent: true }, 202);
      },
    },
    {
      method: 'POST', pattern: /^\/api\/auth\/reset$/, access: PUBLIC,
      handler: busyAware(async ({ req, res, context }) => {
        if (!requireOrigin(req, res)) return;
        const body = await parseBody(req, res, RESET);
        if (!body || !(await linkAllowed(res, context?.ip))) return;
        try {
          await recovery.reset({ token: body.token, password: body.password, ip: context?.ip });
          ok(res, {});
        } catch (err) {
          sendError(res, err);
        }
      }),
    },
    {
      method: 'POST', pattern: /^\/api\/auth\/verify-email$/, access: PUBLIC,
      handler: async ({ req, res, context }) => {
        if (!requireOrigin(req, res)) return;
        const body = await parseBody(req, res, VERIFY);
        if (!body || !(await linkAllowed(res, context?.ip))) return;
        try {
          ok(res, await recovery.verifyEmail({ token: body.token, ip: context?.ip }));
        } catch (err) {
          sendError(res, err);
        }
      },
    },
    {
      method: 'POST', pattern: /^\/api\/me\/email$/, access: SIGNED_IN_SELF,
      handler: async ({ req, res, context }) => {
        const userId = userOr401(context, res, { fresh: true });
        if (!userId) return;
        const body = await parseBody(req, res, CHANGE_EMAIL);
        if (!body) return;
        await recovery.requestEmailChange({ userId, newEmail: body.newEmail, ip: context?.ip });
        ok(res, { sent: true }, 202);
      },
    },
  ];
}
