// How much of its plan an org uses (spec §13, Settings > Usage). The limits themselves are in the
// capability document; the counts are read here, only when the page is opened.
//   GET /api/orgs/:org/usage -> {used: {'limit.recorders': 2, …}}                       members.read
import { ok } from './http-utils.js';
import { actorOf, orgRoute } from './tenancy-route-kit.js';
import { onOrg, orgPath } from './org-route-kit.js';

/**
 * @param {{ usage: ReturnType<typeof import('../tenancy/usage.js').createUsageService> }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function usageRoutes({ usage }) {
  return [
    { method: 'GET', pattern: orgPath('/usage'), access: onOrg('members.read'),
      handler: orgRoute(async ({ res, context }) => ok(res, { used: await usage.current(actorOf(context)) })) },
  ];
}
