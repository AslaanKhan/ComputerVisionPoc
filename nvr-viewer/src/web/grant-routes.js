// Grants (spec §12.3) and "Shared with me" (§12.9). The services authorise themselves (grants.crossOrg for
// a subject outside the org, a feature per field, the role within the caller's own rights at the
// resource); the access declarations here are what access.js checks first.
//   GET    /api/orgs/:org/grants?resource=<type>:<id>&subject=<type>:<id> -> active grants with names  grants.manage
//   POST   /api/orgs/:org/grants     {subject, resource, roleId, validFrom?, validUntil?, schedule?, ipAllow?,
//                                     playbackMaxDays?, note?} -> 201 the grant                         grants.manage
//   PATCH  /api/orgs/:org/grants/:id  the same fields but subject and resource -> the grant             grants.manage
//   DELETE /api/orgs/:org/grants/:id  -> 204 (revoked)                                                  grants.manage
//   GET    /api/me/shared             -> [{org: {id, name}, recorders: [{id, name, cameras}]}]          signed in
// The cross-org recorder list (GET /api/nvrs with shared items, T6.4) is lane A's route.
import { ok } from './http-utils.js';
import { SIGNED_IN } from './access-constants.js';
import { noContent } from './auth-http.js';
import { actorOf, answering, orgRoute } from './tenancy-route-kit.js';
import { objectBody, onOrg, orgPath, param, pathOf } from './org-route-kit.js';

const REF = /^(?<type>[a-z]+):(?<id>[^:]+)$/;

/** `type:id` as {type, id}; anything else goes to the service as it is (its schema answers VALIDATION). */
const refOf = (value) => {
  const m = REF.exec(value);
  return m ? { type: m.groups.type, id: m.groups.id } : value;
};

/** The list filter from the query string: resource and subject only (others reach the strict schema). */
function filterOf(url) {
  const out = {};
  for (const [key, value] of url.searchParams) out[key] = key === 'resource' || key === 'subject' ? refOf(value) : value;
  return out;
}

/**
 * @param {{ grants: ReturnType<typeof import('../tenancy/grants.js').createGrantsService>,
 *   shared: ReturnType<typeof import('../tenancy/shared.js').createSharedWithMe> }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function grantRoutes({ grants, shared }) {
  const LIST = orgPath('/grants');
  const ONE = orgPath('/grants/:id');
  const manage = onOrg('grants.manage');
  return [
    { method: 'GET', pattern: LIST, access: manage,
      handler: orgRoute(async ({ res, url, context }) => ok(res, await grants.list(actorOf(context), filterOf(url)))) },
    { method: 'POST', pattern: LIST, access: manage,
      handler: orgRoute(async ({ req, res, context }) => {
        const body = await objectBody(req, res);
        return body && ok(res, await grants.create(actorOf(context), body), 201);
      }) },
    { method: 'PATCH', pattern: ONE, access: manage,
      handler: orgRoute(async ({ req, res, params, context }) => {
        const body = await objectBody(req, res);
        return body && ok(res, await grants.patch(actorOf(context), param(params, 'id'), body));
      }) },
    { method: 'DELETE', pattern: ONE, access: manage,
      handler: orgRoute(async ({ res, params, context }) => {
        await grants.revoke(actorOf(context), param(params, 'id'));
        return noContent(res);
      }) },
    { method: 'GET', pattern: pathOf('/api/me/shared'), access: SIGNED_IN,
      handler: answering(async ({ res, context }) => ok(res, await shared.list(actorOf(context)))) },
  ];
}
