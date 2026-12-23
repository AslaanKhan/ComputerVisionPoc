// "Invite and give access", for people and groups already here, and "See what they see". The services
// (src/tenancy/access.js, effective-access.js) authorise themselves; the access declarations here are what
// access.js checks first. A new person gets the same `access` list with their invitation (invitation-routes.js).
//   POST /api/orgs/:org/access {subject: {type: 'user'|'group', id}, roleId?, access?: [{resource: {type, id},
//        roleId | permissions, validFrom?, validUntil?, schedule?, ipAllow?, playbackMaxDays?, note?}], revoke?: [grant id],
//        seen?: {roleId?, grantIds: [grant id]}} (what the screen showed: 409 STALE when it is no longer so)
//        -> {subject, grants, added, revoked}; all of it or nothing                  grants.manage (roleId: members.manage too)
//   GET  /api/orgs/:org/places -> {sites: [{id, name}], recorders: [{id, name, siteId}],
//        cameras: [{id, name, cameraNo, recorderId}]}: the ids grants use            grants.manage
//   GET  /api/orgs/:org/members/:userId/access -> {member, role, groups, places: [{resource, permissions, from}],
//        orgNetworks, otherOrgShares}                                                members.manage or grants.manage
import { ACCESS_BODY, ok } from './http-utils.js';
import { actorOf, orgRoute } from './tenancy-route-kit.js';
import { objectBody, onOrg, orgPath, param } from './org-route-kit.js';

/**
 * @param {{ access: ReturnType<typeof import('../tenancy/access.js').createAccessService>,
 *   effective: ReturnType<typeof import('../tenancy/effective-access.js').createEffectiveAccess> }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function accessRoutes({ access, effective }) {
  return [
    { method: 'POST', pattern: orgPath('/access'), access: onOrg('grants.manage'),
      handler: orgRoute(async ({ req, res, context }) => {
        const body = await objectBody(req, res, ACCESS_BODY);
        return body && ok(res, await access.give(actorOf(context), body));
      }) },
    { method: 'GET', pattern: orgPath('/places'), access: onOrg('grants.manage'),
      handler: orgRoute(async ({ res, context }) => ok(res, await access.places(actorOf(context)))) },
    { method: 'GET', pattern: orgPath('/members/:userId/access'),
      access: Object.freeze({ ...onOrg('members.manage'), anyOf: Object.freeze(['grants.manage']) }),
      handler: orgRoute(async ({ res, params, context }) => ok(res, await effective.show(actorOf(context), param(params, 'userId')))) },
  ];
}
