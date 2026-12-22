// What the platform, support, integrator and org-support routes share (PLAT lane, spec §12.3, §12.4, §12.9):
// the people-only and support-session refusals, query strings read into service input, the session cookie
// after a support session starts or ends, and path patterns.
import { fail, ok } from './http-utils.js';
import { cookieMaxAge, noContent, parseBody } from './auth-http.js';
import { setCookies } from '../identity/cookies.js';
import { answering } from './tenancy-route-kit.js';

/** A path segment: anything but a slash (the services answer NOT_FOUND for a malformed id). */
const SEGMENT = '[^/]+';

/**
 * A route pattern from a path with :name segments, e.g. path('/api/platform/orgs/:id').
 * @param {string} template @returns {RegExp}
 */
export function path(template) {
  const body = template.split('/').map((part) => (part.startsWith(':')
    ? `(?<${part.slice(1)}>${SEGMENT})`
    : part.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&'))).join('\\/');
  return new RegExp(`^${body}$`);
}

const refuse = (res, error) => fail(res, 403, error, { code: 'PERMISSION_DENIED' });

/**
 * Refusals before a handler: only a person (an API key or a guest link never reaches these routes, §12.3);
 * `noImpersonation`: never while viewing as someone else (§11.3); `noSupport`: never inside any support
 * session (an org's own decisions about support are the org's people's, not support's).
 * @param {{ noImpersonation?: boolean, noSupport?: boolean }} rules
 * @param {(arg: object) => unknown} handler
 */
export const personRoute = (rules, handler) => answering(async (arg) => {
  const { principal } = arg.context;
  if (principal.kind !== 'user') return refuse(arg.res, "You don't have permission to do this.");
  if (rules.noImpersonation && principal.support?.mode === 'impersonate') {
    return refuse(arg.res, 'Not available while viewing as someone else.');
  }
  if (rules.noSupport && principal.support) return refuse(arg.res, 'Not available during a support session.');
  return handler(arg);
});

/**
 * Service input from a query string: every parameter as given, `numbers` as numbers and `booleans` as
 * booleans ('true' / 'false'). Unknown keys reach the service, whose strict schema answers VALIDATION.
 * @param {URL} url @param {{ numbers?: string[], booleans?: string[] }} [types]
 * @returns {Record<string, unknown>}
 */
export function queryOf(url, { numbers = [], booleans = [] } = {}) {
  const out = {};
  for (const [key, value] of url.searchParams) {
    if (numbers.includes(key)) out[key] = /^\d{1,6}$/.test(value) ? Number(value) : value;
    else if (booleans.includes(key)) out[key] = value === 'true' ? true : value === 'false' ? false : value;
    else out[key] = value;
  }
  return out;
}

/**
 * Sets the rotated session token from a support session's start or end (fixation defence, §11.2), for as long
 * as the sign-in itself lasts. The token never goes in the body.
 * @param {import('node:http').ServerResponse} res
 * @param {ReturnType<typeof import('../identity/cookies.js').createCookieJar>} cookies
 * @param {string|null|undefined} token
 * @param {{ session?: { absoluteExpiresAt: number }|null, now: number }} context
 */
export function setSessionToken(res, cookies, token, context) {
  if (typeof token !== 'string' || !context.session) return;
  setCookies(res, cookies.session(token, cookieMaxAge(context.session, context.now)));
}

/** The JSON body (any object; the service's strict schema checks it), or null after a 400. */
export const anyBody = (req, res) => parseBody(req, res, BODY);
const BODY = { safeParse: (v) => (v !== null && typeof v === 'object' && !Array.isArray(v)
  ? { success: true, data: v }
  : { success: false, error: { issues: [{ path: [], code: 'invalid_type' }] } }) };

export { ok, noContent };
