// What the recovery and passkey routes add to auth-http.js (identity lane A's helpers, used as they are):
// "a signed-in account, optionally signed in within 10 minutes" for SIGNED_IN routes that need a
// step-up, and the plain-English words for a weak password.
import { fail } from './http-utils.js';
import { isFreshAuth } from '../policy/platform.js';

/** The words for checkPasswordPolicy's problems (the same as the change-password route's). */
export const WEAK_TEXT = Object.freeze({
  too_short: 'Use at least 12 characters.',
  too_long: 'Use at most 128 characters.',
  common: 'That password is too common. Choose another.',
  contains_email: "Don't use your email address in your password.",
});
const WEAK_FALLBACK = 'Choose a stronger password.';

/**
 * A refused password as the standard VALIDATION details (§12.9): one issue per broken rule, at `path`.
 * @param {readonly string[]} problems  checkPasswordPolicy's codes @param {string} path  the body field
 * @returns {{ issues: { path: string, message: string }[] }}
 */
export const weakPasswordDetails = (problems, path) => ({
  issues: (problems.length ? problems : ['']).map((p) => ({ path, message: WEAK_TEXT[p] ?? WEAK_FALLBACK })),
});

/**
 * Answers 400 VALIDATION for a refused password, the first broken rule as the error text.
 * @param {import('node:http').ServerResponse} res @param {readonly string[]} problems @param {string} path
 */
export function sendWeakPassword(res, problems, path) {
  const details = weakPasswordDetails(problems, path);
  return fail(res, 400, details.issues[0].message, { code: 'VALIDATION', details });
}

/**
 * The signed-in user's id, or null after answering 401: UNAUTHENTICATED without an account (the
 * legacy principal of NVR_APP_AUTH=off has none), and, with `fresh`, STEP_UP_REQUIRED when the last
 * sign-in or step-up is more than 10 minutes old.
 * @param {{ principal?: { kind?: string, userId?: string, authAt?: number }, now?: number }|undefined} context
 * @param {import('node:http').ServerResponse} res
 * @param {{ fresh?: boolean }} [opts]
 * @returns {string|null}
 */
export function userOr401(context, res, { fresh = false } = {}) {
  const principal = context?.principal;
  if (principal?.kind !== 'user' || typeof principal.userId !== 'string') {
    fail(res, 401, 'Sign in to continue.', { code: 'UNAUTHENTICATED' });
    return null;
  }
  if (fresh && !isFreshAuth(principal, context.now ?? Date.now())) {
    fail(res, 401, 'Confirm it\'s you to continue.', { code: 'STEP_UP_REQUIRED' });
    return null;
  }
  return principal.userId;
}
