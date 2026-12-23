// Small helpers shared by the sign-in, 2FA, step-up and "me" routes (user-management spec §12.1).
import { fail, readJson } from './http-utils.js';
import { retryAfterSeconds } from '../identity/throttle.js';
import { plainIssues } from '../plain-issues.js';

/** How long a client should wait after PASSWORD_HASH_BUSY. */
const BUSY_RETRY_SECONDS = 5;

/**
 * The body parsed with a zod schema, or null after answering 400 VALIDATION with the standard
 * details.issues [{path, message}] (§12.9; plain English, never the values).
 * @template T
 * @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res
 * @param {import('zod').ZodType<T>} schema
 * @returns {Promise<T|null>}
 */
export async function parseBody(req, res, schema, limit) {
  const parsed = schema.safeParse(await readJson(req, limit));
  if (parsed.success) return parsed.data;
  fail(res, 400, 'Some of the details are missing or not valid.', { code: 'VALIDATION', details: { issues: plainIssues(parsed.error) } });
  return null;
}

/** @param {import('node:http').ServerResponse} res */
export function noContent(res) {
  res.writeHead(204, { 'Cache-Control': 'no-store' });
  res.end();
}

/** 429 RATE_LIMITED with Retry-After (seconds). @param {import('node:http').ServerResponse} res @param {number} seconds */
export function rateLimited(res, seconds) {
  res.setHeader('Retry-After', String(Math.max(1, Math.ceil(seconds))));
  fail(res, 429, 'Too many tries. Wait a little, then try again.', { code: 'RATE_LIMITED' });
}

/** 429 from a fixed-window verdict of the throttle (its retryAfter is in seconds). */
export const rateLimitedFor = (res, verdict) => rateLimited(res, verdict.retryAfter);

/** 503 PASSWORD_HASH_BUSY: too many sign-ins at once (passwords.js). @param {import('node:http').ServerResponse} res */
export function hashBusy(res) {
  res.setHeader('Retry-After', String(BUSY_RETRY_SECONDS));
  fail(res, 503, 'Signing in is busy right now. Try again in a moment.', { code: 'PASSWORD_HASH_BUSY' });
}

/** @param {unknown} err */
export const isHashBusy = (err) => /** @type {any} */ (err)?.code === 'PASSWORD_HASH_BUSY';

/** Runs a handler, answering 503 when password hashing is saturated. */
export const busyAware = (handler) => async (arg) => {
  try {
    return await handler(arg);
  } catch (err) {
    if (isHashBusy(err)) return hashBusy(arg.res);
    throw err;
  }
};

/**
 * Spec §10.6: sign-in, sign-up and reset also need an Origin header (browsers always send one on POST;
 * guard.js has already checked that a present one is ours). Answers 403 and returns false without it.
 * @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res
 */
export function requireOrigin(req, res) {
  if (typeof req.headers.origin === 'string' && req.headers.origin !== 'null') return true;
  fail(res, 403, 'Requests from other websites are not allowed.', { code: 'CROSS_ORIGIN' });
  return false;
}

/** The request's User-Agent, for the device list. @param {import('node:http').IncomingMessage} req */
export const userAgentOf = (req) => (typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '');

/** Seconds until a session's absolute expiry: the session cookie's Max-Age. */
export const cookieMaxAge = (session, now) => retryAfterSeconds(session.absoluteExpiresAt - now);


/**
 * Routes that are a person's own pages: a guest link or an API key (signed in, but nobody's account) is
 * refused with 403.
 * @param {import('./http-utils.js').Route[]} routes @returns {import('./http-utils.js').Route[]}
 */
export const userOnly = (routes) => routes.map((route) => ({
  ...route,
  handler: (arg) => (arg.context.principal.kind === 'user'
    ? route.handler(arg)
    : fail(arg.res, 403, "You don't have permission to do this.", { code: 'PERMISSION_DENIED' })),
}));
