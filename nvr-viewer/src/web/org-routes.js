// The org itself (spec §12.2): the services in src/tenancy/orgs.js authorise themselves; the access
// declarations here are what access.js checks first.
//   GET   /api/orgs/:org  -> {id, slug, name, kind, plan, status, parent, security}   any right in the org
//   PATCH /api/orgs/:org  {name?, security?: {require2fa?, sessionIdleHours?, ipAllowlist?,
//                          supportApprovalRequired?, supportEmails?}} -> the org        org.settings (+ features)
import { ok } from './http-utils.js';
import { SIGNED_IN } from './access-constants.js';
import { actorOf, orgRoute } from './tenancy-route-kit.js';
import { objectBody, onOrg, orgPath } from './org-route-kit.js';

/**
 * @param {{ orgs: ReturnType<typeof import('../tenancy/orgs.js').createOrgsService> }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function orgRoutes({ orgs }) {
  const ONE = orgPath();
  return [
    // Any member, or anyone with a grant here: the service refuses everyone else (NOT_FOUND).
    { method: 'GET', pattern: ONE, access: SIGNED_IN,
      handler: orgRoute(async ({ res, context }) => ok(res, await orgs.get(actorOf(context)))) },
    { method: 'PATCH', pattern: ONE, access: onOrg('org.settings'),
      handler: orgRoute(async ({ req, res, context }) => {
        const body = await objectBody(req, res);
        return body && ok(res, await orgs.patch(actorOf(context), body));
      }) },
  ];
}
