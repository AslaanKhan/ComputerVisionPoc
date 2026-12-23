// Invitation routes (spec §12.9, T3.13). The service (src/identity/invitations.js) authorises itself;
// the access declarations here are what access.js checks first.
//   GET    /api/orgs/:org/invitations             -> [{id, email, role, groups, createdAt, expiresAt}]
//   POST   /api/orgs/:org/invitations {email, roleId, groupIds?} -> 201 {…invitation, emailed, link?}
//          or {email, roleId?, groupIds?, access: [{resource, roleId | permissions, …limits}]}: the places they get
//          when they join, as in access-routes.js (grants.manage too); without roleId, nothing across the org
//   POST   /api/orgs/:org/invitations/:id/resend  -> {…invitation, emailed, link?}
//   DELETE /api/orgs/:org/invitations/:id         -> 204
//   GET    /api/invitations/:token                -> the public page's view          (public, rate-limited)
//   POST   /api/invitations/:token/accept         -> {orgId, next: 'done'|'mfa_setup'} (public, same origin)
// Accepting as a new account signs it in (the session cookie) in the invited org; signed in, the
// session moves to that org.
import { z } from 'zod';
import { ACCESS_BODY, ok } from './http-utils.js';
import { PUBLIC } from './access-constants.js';
import { ORG } from './resolvers.js';
import { busyAware, noContent, parseBody, requireOrigin, userAgentOf } from './auth-http.js';
import { startSession } from './auth-routes.js';
import { sendWeakPassword } from './auth-route-kit.js';
import { actorOf, answering, orgRoute, sendTenancyError } from './tenancy-route-kit.js';
import { TenancyError } from '../tenancy/errors.js';

const MANAGE = Object.freeze({ perm: 'members.manage', resource: ORG });
const ORG_PATH = '^\\/api\\/orgs\\/(?<org>[^/]+)\\/invitations';
const LIST = new RegExp(`${ORG_PATH}$`);
const ONE = new RegExp(`${ORG_PATH}\\/(?<id>[^/]+)$`);
const RESEND = new RegExp(`${ORG_PATH}\\/(?<id>[^/]+)\\/resend$`);
const SHOW = /^\/api\/invitations\/(?<token>[^/]+)$/;
const ACCEPT = /^\/api\/invitations\/(?<token>[^/]+)\/accept$/;

// The service checks the fields (it answers VALIDATION with the problems); here only the shape.
const Create = z.object({}).passthrough();
const Empty = z.object({}).strict();
const Accept = z.union([
  Empty,
  z.object({ displayName: z.string().max(400), password: z.string().max(1024) }).strict(),
]);

/** A weak password's first problem in plain English, as the other password routes word it. */
function acceptError(res, err) {
  const problems = err instanceof TenancyError ? err.details?.problems : undefined;
  if (Array.isArray(problems)) return sendWeakPassword(res, problems, 'password');
  return sendTenancyError(res, err);
}

/**
 * @param {{
 *   invitations: ReturnType<typeof import('../identity/invitations.js').createInvitations>,
 *   cookies: ReturnType<typeof import('../identity/cookies.js').createCookieJar>,
 *   now?: () => number,
 * }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function invitationRoutes({ invitations, cookies, now = Date.now }) {
  const accept = busyAware(async ({ req, res, params, context }) => {
    if (!requireOrigin(req, res)) return undefined;
    const body = await parseBody(req, res, Accept);
    if (!body) return undefined;
    try {
      const done = await invitations.accept({ token: decodeURIComponent(params.token), principal: context.principal,
        ...body, ip: context.ip, userAgent: userAgentOf(req) });
      if (done.made) startSession(res, cookies, done.made, now());
      return ok(res, { orgId: done.orgId, next: done.next });
    } catch (err) {
      return acceptError(res, err);
    }
  });

  return [
    { method: 'GET', pattern: LIST, access: MANAGE,
      handler: orgRoute(async ({ res, context }) => ok(res, await invitations.list(actorOf(context)))) },
    { method: 'POST', pattern: LIST, access: MANAGE,
      handler: orgRoute(async ({ req, res, context }) => {
        const body = await parseBody(req, res, Create, ACCESS_BODY);
        if (!body) return undefined;
        return ok(res, await invitations.create(actorOf(context), body), 201);
      }) },
    { method: 'POST', pattern: RESEND, access: MANAGE,
      handler: orgRoute(async ({ req, res, params, context }) => {
        if (!(await parseBody(req, res, Empty))) return undefined;
        return ok(res, await invitations.resend(actorOf(context), params.id));
      }) },
    { method: 'DELETE', pattern: ONE, access: MANAGE,
      handler: orgRoute(async ({ res, params, context }) => {
        await invitations.revoke(actorOf(context), params.id);
        return noContent(res);
      }) },
    { method: 'GET', pattern: SHOW, access: PUBLIC,
      handler: answering(async ({ res, params, context }) => ok(res,
        await invitations.show({ token: decodeURIComponent(params.token), ip: context.ip }))) },
    { method: 'POST', pattern: ACCEPT, access: PUBLIC, handler: accept },
  ];
}
