// API key routes (spec §12.3, T7.3). The service is src/identity/api-keys.js.
//   GET    /api/orgs/:org/api-keys                 -> [key]   (never the secret)
//   POST   /api/orgs/:org/api-keys {name, scopes[], siteIds?, expiresAt?} -> 201 {id, key} (shown once)
//   DELETE /api/orgs/:org/api-keys/:id             -> 204
// apiKeys.manage is sensitive: access.js asks for a recent sign-in (STEP_UP_REQUIRED) first.
import { z } from 'zod';
import { ok } from './http-utils.js';
import { ORG } from './resolvers.js';
import { noContent, parseBody } from './auth-http.js';
import { actorOf, orgRoute } from './tenancy-route-kit.js';

const MANAGE = Object.freeze({ perm: 'apiKeys.manage', resource: ORG });
const LIST = /^\/api\/orgs\/(?<org>[^/]+)\/api-keys$/;
const ONE = /^\/api\/orgs\/(?<org>[^/]+)\/api-keys\/(?<id>[^/]+)$/;
const Create = z.object({}).passthrough();

/**
 * @param {{ apiKeys: ReturnType<typeof import('../identity/api-keys.js').createApiKeys> }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function apiKeyRoutes({ apiKeys }) {
  return [
    { method: 'GET', pattern: LIST, access: MANAGE,
      handler: orgRoute(async ({ res, context }) => ok(res, await apiKeys.list(actorOf(context)))) },
    { method: 'POST', pattern: LIST, access: MANAGE,
      handler: orgRoute(async ({ req, res, context }) => {
        const body = await parseBody(req, res, Create);
        if (!body) return undefined;
        return ok(res, await apiKeys.create(actorOf(context), body), 201);
      }) },
    { method: 'DELETE', pattern: ONE, access: MANAGE,
      handler: orgRoute(async ({ res, params, context }) => {
        await apiKeys.revoke(actorOf(context), params.id);
        return noContent(res);
      }) },
  ];
}
