// What the org-scoped routes of identity lane B (invitations, member reset links, guest links, API keys)
// share: the tenancy Actor built from the request context, the :org check, and TenancyErrors answered
// through the envelope ({ success: false, error, code, details }).
import { fail } from './http-utils.js';
import { TenancyError } from '../tenancy/errors.js';

/**
 * The actor a tenancy service takes: who, the snapshot of the org they act in, and the request.
 * @param {{ principal: object, snap: object, policyCtx: object }} context
 * @returns {import('../tenancy/actor.js').Actor}
 */
export const actorOf = (context) => ({ principal: context.principal, snapshot: context.snap, ctx: context.policyCtx });

/**
 * The :org in the path must be the org the request is judged in (the session's active org); another
 * org's id is 404, as for anything the caller cannot see.
 * @returns {boolean} false after answering 404
 */
export function sameOrg(params, context, res) {
  if (params.org && params.org === context?.snap?.org?.id) return true;
  fail(res, 404, 'Not found.', { code: 'NOT_FOUND' });
  return false;
}

/**
 * Answers a TenancyError (with Retry-After for RATE_LIMITED); rethrows anything else.
 * @param {import('node:http').ServerResponse} res @param {unknown} err
 */
export function sendTenancyError(res, err) {
  if (!(err instanceof TenancyError)) throw err;
  if (err.code === 'RATE_LIMITED' && typeof err.details?.retryAfter === 'number') {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(err.details.retryAfter))));
  }
  return fail(res, err.status, err.message, { code: err.code, ...(err.details ? { details: err.details } : {}) });
}

/** Wraps a handler so TenancyErrors become answers. */
export const answering = (handler) => async (arg) => {
  try {
    return await handler(arg);
  } catch (err) {
    return sendTenancyError(arg.res, err);
  }
};

/** An org route: checks :org first, then runs the handler with TenancyErrors answered. */
export const orgRoute = (handler) => answering(async (arg) => {
  if (!sameOrg(arg.params, arg.context, arg.res)) return undefined;
  return handler(arg);
});
