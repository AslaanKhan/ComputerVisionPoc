// Small pieces the recovery and passkey routes share (spec §10.6, §12, §12.1): strict zod bodies,
// the Origin rule of the public auth endpoints, 429 RATE_LIMITED with Retry-After, "a signed-in
// account" and "signed in within 10 minutes" (step-up). Answers use the envelope of http-utils.js.
import { BodyError, fail, readJson } from './http-utils.js';
import { isFreshAuth } from '../policy/platform.js';

export const TOO_MANY = 'Too many tries. Wait a few minutes, then try again.';

/**
 * The body checked against a strict zod schema, or null after answering 400 VALIDATION.
 * @template T @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res
 * @param {import('zod').ZodType<T>} schema @returns {Promise<T|null>}
 */
export async function bodyOr400(req, res, schema) {
  let raw;
  try {
    raw = await readJson(req);
  } catch (err) {
    if (err instanceof BodyError) { fail(res, 400, err.message, { code: 'VALIDATION' }); return null; }
    throw err;
  }
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const details = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(body)'))];
  fail(res, 400, 'Please check the form and try again.', { code: 'VALIDATION', details });
  return null;
}

/**
 * Sign-in, reset and other public auth endpoints need an Origin header (browsers always send one on
 * POST); the guard has already checked that it matches. False after answering 403.
 * @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res
 */
export function originPresent(req, res) {
  if (req.headers?.origin) return true;
  fail(res, 403, 'This request must come from the app.', { code: 'ORIGIN_REQUIRED' });
  return false;
}

/** 429 RATE_LIMITED with Retry-After (whole seconds). */
export function sendRateLimited(res, retryAfter) {
  res.setHeader('Retry-After', String(Math.max(1, Math.ceil(retryAfter))));
  return fail(res, 429, TOO_MANY, { code: 'RATE_LIMITED' });
}

/**
 * The signed-in user's id, or null after answering: 401 for no account (the legacy principal of
 * NVR_APP_AUTH=off has none), and, with `fresh`, 401 STEP_UP_REQUIRED when the last sign-in or step-up
 * is more than 10 minutes old.
 * @param {{ principal?: { kind?: string, userId?: string, authAt?: number }, now?: number }|undefined} context
 * @param {import('node:http').ServerResponse} res
 * @param {{ fresh?: boolean }} [opts]
 * @returns {string|null}
 */
export function userOr401(context, res, { fresh = false } = {}) {
  const principal = context?.principal;
  if (principal?.kind !== 'user' || typeof principal.userId !== 'string') {
    fail(res, 401, 'Sign in to continue.', { code: 'NOT_SIGNED_IN' });
    return null;
  }
  if (fresh && !isFreshAuth(principal, context.now ?? Date.now())) {
    fail(res, 401, 'Sign in again to continue.', { code: 'STEP_UP_REQUIRED' });
    return null;
  }
  return principal.userId;
}

/** 503 when password hashing is saturated (passwords.js PasswordHashBusyError); else false. */
export function sentBusy(res, err) {
  if (err?.code !== 'PASSWORD_HASH_BUSY') return false;
  res.setHeader('Retry-After', '5');
  fail(res, 503, 'The server is busy. Try again in a moment.', { code: 'BUSY' });
  return true;
}
