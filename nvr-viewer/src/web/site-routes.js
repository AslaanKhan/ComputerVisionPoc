// Sites (spec §12.2, §12.9): the service (src/tenancy/sites.js) authorises itself; the access declarations
// here are what access.js checks first.
//   GET    /api/orgs/:org/sites      -> [{id, name, timezone, address, recorderCount, createdAt}]
//                                       signed in; the sites where the caller has recorders.read
//   POST   /api/orgs/:org/sites      {name, timezone, address?} -> 201 the site     sites.manage (org.sites)
//   PATCH  /api/orgs/:org/sites/:id  the changed fields; address null clears it -> the site  sites.manage
//   DELETE /api/orgs/:org/sites/:id  -> 204 (409 SITE_NOT_EMPTY {recorders})                sites.manage
// Moving a recorder (PUT /api/nvrs/:id/site) is lane A's route on the recorder; sites.moveRecorder does it.
import { ok } from './http-utils.js';
import { SIGNED_IN } from './access-constants.js';
import { noContent } from './auth-http.js';
import { actorOf, orgRoute } from './tenancy-route-kit.js';
import { objectBody, onOrg, orgPath, param } from './org-route-kit.js';

/**
 * @param {{ sites: ReturnType<typeof import('../tenancy/sites.js').createSitesService> }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function siteRoutes({ sites }) {
  const LIST = orgPath('/sites');
  const ONE = orgPath('/sites/:id');
  return [
    // Someone with recorders.read on one site only still sees that site, so the org-level check is left to
    // the service, which lists the sites where the caller may see recorders (an empty list for nobody).
    { method: 'GET', pattern: LIST, access: SIGNED_IN,
      handler: orgRoute(async ({ res, context }) => ok(res, await sites.list(actorOf(context)))) },
    { method: 'POST', pattern: LIST, access: onOrg('sites.manage'),
      handler: orgRoute(async ({ req, res, context }) => {
        const body = await objectBody(req, res);
        return body && ok(res, await sites.create(actorOf(context), body), 201);
      }) },
    { method: 'PATCH', pattern: ONE, access: onOrg('sites.manage'),
      handler: orgRoute(async ({ req, res, params, context }) => {
        const body = await objectBody(req, res);
        return body && ok(res, await sites.patch(actorOf(context), param(params, 'id'), body));
      }) },
    { method: 'DELETE', pattern: ONE, access: onOrg('sites.manage'),
      handler: orgRoute(async ({ res, params, context }) => {
        await sites.remove(actorOf(context), param(params, 'id'));
        return noContent(res);
      }) },
  ];
}
