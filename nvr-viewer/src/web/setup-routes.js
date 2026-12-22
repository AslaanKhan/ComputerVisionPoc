// The first-run setup page's API (spec §11.1, §12.9), behind the one-time link scripts/bootstrap.js prints:
//   GET  /api/setup/:token            -> {email, name}: who the link is for; 404 TOKEN_INVALID when it is not live
//   POST /api/setup/:token {password, displayName?} -> {next: 'mfa_setup'} and a setup session cookie that may
//        only enrol TOTP; 400 TOKEN_INVALID, 400 VALIDATION (a weak password: details.issues at 'password')
// displayName, when given, replaces the name given to the script. The token is never echoed, and logged paths
// hide it (log-path.js).
import { z } from 'zod';
import { fail, ok } from './http-utils.js';
import { PUBLIC } from './access-constants.js';
import { parseBody, requireOrigin, userAgentOf } from './auth-http.js';
import { answering } from './tenancy-route-kit.js';
import { setSessionToken } from './platform-route-kit.js';
import { DISPLAY_NAME_MAX, withoutControl } from '../identity/names.js';

const PATH = /^\/api\/setup\/(?<token>[A-Za-z0-9_-]{1,64})$/;
const Complete = z.strictObject({ password: z.string().min(1).max(1024), displayName: withoutControl(z.string().trim().max(DISPLAY_NAME_MAX)).optional() });
const NOT_LIVE = 'This setup link is not valid any more. Run the bootstrap script again.';

/**
 * @param {{ bootstrap: ReturnType<typeof import('../platform/bootstrap.js').createBootstrap>,
 *   sessions: { lookup: (token: string) => Promise<{ absoluteExpiresAt: number }|null> },
 *   cookies: ReturnType<typeof import('../identity/cookies.js').createCookieJar>, now?: () => number }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function setupRoutes({ bootstrap, sessions, cookies, now = Date.now }) {
  const peek = async ({ res, params }) => {
    const who = await bootstrap.peek(params.token);
    return who ? ok(res, who) : fail(res, 404, NOT_LIVE, { code: 'TOKEN_INVALID' });
  };

  const complete = answering(async ({ req, res, params, context }) => {
    if (!requireOrigin(req, res)) return undefined;
    const body = await parseBody(req, res, Complete);
    if (!body) return undefined;
    const done = await bootstrap.complete({ token: params.token, password: body.password,
      ...(body.displayName ? { displayName: body.displayName } : {}), ip: context.ip, userAgent: userAgentOf(req).slice(0, 300) });
    const session = done.token ? await sessions.lookup(done.token) : null;
    setSessionToken(res, cookies, done.token, { session, now: now() });
    return ok(res, { next: done.next });
  });

  return [
    { method: 'GET', pattern: PATH, access: PUBLIC, handler: peek },
    { method: 'POST', pattern: PATH, access: { ...PUBLIC, selfAudit: true }, handler: complete }, // platform.bootstrap row
  ];
}
