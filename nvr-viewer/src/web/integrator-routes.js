// An integrator's routes for its customer orgs (spec §6a, T7.1, T7.2; `GET …/children` as §12.9 has it).
// :org is the integrator (the request's org). Each declares customers.manage on the org; the services check
// the rest (an integrator org, the parent ceiling, the fleet feature).
//   GET    /api/orgs/:org/children                       -> [{org: {id, name, kind, plan, status, …}, usage}]
//   POST   /api/orgs/:org/children {name, slug, kind, plan, ownerEmail} -> 201 {org, invitation: {id, email, link, expiresAt}}
//   PUT    /api/orgs/:org/children/:child/overrides/:key {on?|limit?, reason, expiresAt?, confirm?} -> the changes
//   DELETE /api/orgs/:org/children/:child/overrides/:key -> 204
//   POST   /api/orgs/:org/children/:child/enter {reason, minutes?, write?} -> 201 {session} (+ the session cookie)
//   GET    /api/orgs/:org/fleet                          -> {items: [{org, recorders, health}], totals}
// Leaving or asking for write access inside the customer org uses the banner's routes (support-routes.js).
// None of these is open while viewing as someone else.
import { ORG } from './resolvers.js';
import { anyBody, noContent, ok, path, personRoute, setSessionToken } from './platform-route-kit.js';
import { actorOf, sameOrg } from './tenancy-route-kit.js';

// The service audits its changes (selfAudit); never while viewing as someone else (noImpersonation).
const MANAGE = Object.freeze({ perm: 'customers.manage', resource: ORG, selfAudit: true, noImpersonation: true });

/** The org as the UI reads it: `plan` (the plan's key). */
const childView = ({ org, usage }) => ({ org: { ...org, plan: org.planKey }, usage });

/** An org route of this file: a person, never while impersonating, :org the request's org. */
const integratorRoute = (handler) => personRoute({ noImpersonation: true }, async (arg) => {
  if (!sameOrg(arg.params, arg.context, arg.res)) return undefined;
  return handler(arg);
});

/** The handler with the JSON body read first (null after a 400). */
const withBody = (handler) => async (arg) => {
  const body = await anyBody(arg.req, arg.res);
  return body ? handler({ ...arg, body }) : undefined;
};

/**
 * @param {{ integrators: ReturnType<typeof import('../platform/integrators.js').createIntegratorService>,
 *   fleet: ReturnType<typeof import('../platform/fleet.js').createFleetService>,
 *   cookies: ReturnType<typeof import('../identity/cookies.js').createCookieJar> }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function integratorRoutes({ integrators, fleet, cookies }) {
  const children = path('/api/orgs/:org/children');
  const override = path('/api/orgs/:org/children/:child/overrides/:key');
  return [
    { method: 'GET', pattern: children, access: MANAGE, handler: integratorRoute(async ({ res, context }) =>
      ok(res, (await integrators.listChildren(actorOf(context))).map(childView))) },
    { method: 'POST', pattern: children, access: MANAGE, handler: integratorRoute(withBody(async ({ res, context, body }) => {
      const made = await integrators.createChild(actorOf(context), body);
      return ok(res, { org: { ...made.org, plan: made.org.planKey }, invitation: made.invitation }, 201);
    })) },
    { method: 'PUT', pattern: override, access: MANAGE, handler: integratorRoute(withBody(async ({ res, params, context, body }) =>
      ok(res, await integrators.setChildOverride(actorOf(context), params.child, { ...body, featureKey: params.key })))) },
    { method: 'DELETE', pattern: override, access: MANAGE, handler: integratorRoute(async ({ res, params, context }) => {
      await integrators.clearChildOverride(actorOf(context), params.child, params.key);
      return noContent(res);
    }) },
    { method: 'POST', pattern: path('/api/orgs/:org/children/:child/enter'), access: MANAGE,
      handler: integratorRoute(withBody(async ({ res, params, context, body }) => {
        const entered = await integrators.enterChild(actorOf(context), { ...body, orgId: params.child });
        setSessionToken(res, cookies, entered.token, context);
        return ok(res, { session: entered.session }, 201);
      })) },
    { method: 'GET', pattern: path('/api/orgs/:org/fleet'), access: MANAGE, handler: integratorRoute(async ({ res, context }) =>
      ok(res, await fleet.fleet(actorOf(context)))) },
  ];
}
