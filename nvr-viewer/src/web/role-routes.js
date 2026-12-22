// Roles (spec §12.3, §12.9): the service (src/tenancy/roles.js) authorises itself (entitled ∩ the caller's
// own permissions, built-ins never change); the access declarations here are what access.js checks first.
//   GET    /api/orgs/:org/roles      -> [{id, key, name, description, builtin, permissions, updatedAt}]  members.read, grants.manage or groups.manage
//   POST   /api/orgs/:org/roles      {name, description?, permissions} -> 201 the role              roles.manage
//   PATCH  /api/orgs/:org/roles/:id  + If-Match: <updatedAt> -> the role (409 STALE on a mismatch)   roles.manage
//   DELETE /api/orgs/:org/roles/:id  -> 204 (409 ROLE_IN_USE {members, invitations, grants})          roles.manage
import { ok } from './http-utils.js';
import { noContent } from './auth-http.js';
import { actorOf, orgRoute } from './tenancy-route-kit.js';
import { objectBody, onOrg, orgPath, param } from './org-route-kit.js';
import { LIST_PEOPLE_PERMS } from '../tenancy/actor.js';

/** The list is also for whoever manages sharing or groups: their pickers need it (the service checks the same). */
const LIST_ACCESS = Object.freeze({ ...onOrg(LIST_PEOPLE_PERMS[0]), anyOf: LIST_PEOPLE_PERMS.slice(1) });

const MAX_IF_MATCH = 64;

/** The If-Match header as the UI sends it (the role's updatedAt; one pair of quotes allowed), or undefined. */
function ifMatchOf(req) {
  const raw = req.headers?.['if-match'];
  if (typeof raw !== 'string' || raw === '' || raw.length > MAX_IF_MATCH) return undefined;
  return raw.length > 1 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
}

/**
 * @param {{ roles: ReturnType<typeof import('../tenancy/roles.js').createRolesService> }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function roleRoutes({ roles }) {
  const LIST = orgPath('/roles');
  const ONE = orgPath('/roles/:id');
  return [
    { method: 'GET', pattern: LIST, access: LIST_ACCESS,
      handler: orgRoute(async ({ res, context }) => ok(res, await roles.list(actorOf(context)))) },
    { method: 'POST', pattern: LIST, access: onOrg('roles.manage'),
      handler: orgRoute(async ({ req, res, context }) => {
        const body = await objectBody(req, res);
        return body && ok(res, await roles.create(actorOf(context), body), 201);
      }) },
    { method: 'PATCH', pattern: ONE, access: onOrg('roles.manage'),
      handler: orgRoute(async ({ req, res, params, context }) => {
        const body = await objectBody(req, res);
        const ifMatch = ifMatchOf(req);
        return body && ok(res, await roles.patch(actorOf(context), param(params, 'id'), body, ifMatch === undefined ? {} : { ifMatch }));
      }) },
    { method: 'DELETE', pattern: ONE, access: onOrg('roles.manage'),
      handler: orgRoute(async ({ res, params, context }) => {
        await roles.remove(actorOf(context), param(params, 'id'));
        return noContent(res);
      }) },
  ];
}
