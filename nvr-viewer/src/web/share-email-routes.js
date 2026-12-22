// Sharing by email (spec §12.9). The service is src/identity/share-email.js.
//   POST /api/orgs/:org/share-email {email, resource: {type, id}, roleId, validFrom?, validUntil?, schedule?,
//        ipAllow?, playbackMaxDays?, note?} -> 201 {grant} (the address has an account)
//                                            or 201 {invitation: {id, email, link, expiresAt}} (it has none yet)
// grants.manage here; the service also asks for grants.crossOrg and keeps the role within the caller's rights.
import { z } from 'zod';
import { ok } from './http-utils.js';
import { ORG } from './resolvers.js';
import { parseBody } from './auth-http.js';
import { actorOf, orgRoute } from './tenancy-route-kit.js';

const PATH = /^\/api\/orgs\/(?<org>[^/]+)\/share-email$/;
const Body = z.object({}).passthrough(); // the service checks the fields (VALIDATION with details.issues)

/**
 * @param {{ shares: { share: (actor: object, input: object) => Promise<object> } }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function shareEmailRoutes({ shares }) {
  return [{
    method: 'POST', pattern: PATH, access: { perm: 'grants.manage', resource: ORG },
    handler: orgRoute(async ({ req, res, context }) => {
      const body = await parseBody(req, res, Body);
      if (!body) return undefined;
      return ok(res, await shares.share(actorOf(context), body), 201);
    }),
  }];
}
