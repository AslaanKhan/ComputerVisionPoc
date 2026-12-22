// POST /api/orgs/:org/members/:userId/reset-link {} -> {link, expiresAt (ms)} (spec §12.9). The admin
// hands the link over by hand while there is no mail provider. See src/identity/member-reset.js.
import { z } from 'zod';
import { ok } from './http-utils.js';
import { ORG } from './resolvers.js';
import { parseBody } from './auth-http.js';
import { actorOf, orgRoute } from './tenancy-route-kit.js';

const PATH = /^\/api\/orgs\/(?<org>[^/]+)\/members\/(?<userId>[^/]+)\/reset-link$/;
const Empty = z.object({}).strict();

/**
 * @param {{ resets: ReturnType<typeof import('../identity/member-reset.js').createMemberResetLinks> }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function memberResetRoutes({ resets }) {
  return [{
    method: 'POST', pattern: PATH, access: { perm: 'members.manage', resource: ORG },
    handler: orgRoute(async ({ req, res, params, context }) => {
      if (!(await parseBody(req, res, Empty))) return undefined;
      return ok(res, await resets.issue(actorOf(context), params.userId));
    }),
  }];
}
