// Groups (spec §12.3, §12.9): the service (src/tenancy/groups.js) authorises itself (a new member gets the
// group's grants, so each must be one the caller could give); the access declarations here are what
// access.js checks first. Everything needs groups.manage (the members.groups feature).
//   GET    /api/orgs/:org/groups              -> [{id, name, description, memberCount}]
//   POST   /api/orgs/:org/groups              {name, description?} -> 201 the group
//   PATCH  /api/orgs/:org/groups/:id          {name?, description?} -> the group
//   DELETE /api/orgs/:org/groups/:id          -> 204
//   PUT    /api/orgs/:org/groups/:id/members  {userIds} (the whole new list) -> {id, userIds}
import { ok } from './http-utils.js';
import { noContent } from './auth-http.js';
import { actorOf, orgRoute } from './tenancy-route-kit.js';
import { objectBody, onOrg, orgPath, param } from './org-route-kit.js';

/**
 * @param {{ groups: ReturnType<typeof import('../tenancy/groups.js').createGroupsService> }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function groupRoutes({ groups }) {
  const LIST = orgPath('/groups');
  const ONE = orgPath('/groups/:id');
  const MEMBERS = orgPath('/groups/:id/members');
  const manage = onOrg('groups.manage');
  /** A route whose body is a JSON object, answered by `act`. */
  const withBody = (act, status = 200) => orgRoute(async ({ req, res, params, context }) => {
    const body = await objectBody(req, res);
    return body && ok(res, await act(actorOf(context), params, body), status);
  });
  return [
    { method: 'GET', pattern: LIST, access: manage,
      handler: orgRoute(async ({ res, context }) => ok(res, await groups.list(actorOf(context)))) },
    { method: 'POST', pattern: LIST, access: manage, handler: withBody((actor, _p, body) => groups.create(actor, body), 201) },
    { method: 'PATCH', pattern: ONE, access: manage, handler: withBody((actor, p, body) => groups.patch(actor, param(p, 'id'), body)) },
    { method: 'DELETE', pattern: ONE, access: manage,
      handler: orgRoute(async ({ res, params, context }) => {
        await groups.remove(actorOf(context), param(params, 'id'));
        return noContent(res);
      }) },
    { method: 'PUT', pattern: MEMBERS, access: manage,
      handler: withBody((actor, p, body) => groups.setMembers(actor, param(p, 'id'), body)) },
  ];
}
