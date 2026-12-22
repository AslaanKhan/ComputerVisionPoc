// The platform console's routes (spec §11.7, §12.4; the shapes public/js/platform/platform-api.js sends).
// Each declares the coarse platform permission that access.js checks with can() (step-up, the passkey rule,
// never while viewing as someone); the service then checks the staff member's org scope and anything finer.
//   GET    /api/platform/orgs?q&kind&plan&status&parentId&limit&cursor  -> {items, nextCursor}   orgs.read
//   POST   /api/platform/orgs {name, slug, kind, plan, parentId?, ownerEmail} -> 201 {org, invitation}  orgs.manage
//   GET    /api/platform/orgs/:id                       -> the org with usage                       orgs.read
//   GET    /api/platform/orgs/:id/members ?q&limit       -> {items:[{userId, name, email, roleKey,     orgs.read
//                                                          roleName, status}], truncated} (no staff; "View as…")
//   PATCH  /api/platform/orgs/:id {plan?, status?, parentId?, reason?} -> the org                   orgs.manage
//   DELETE /api/platform/orgs/:id {confirmSlug, reason, confirmProtected?} -> the org, pending     orgs.delete
//   POST   /api/platform/orgs/:id/restore {reason}       -> the org                                  orgs.manage
//   GET    /api/platform/orgs/:id/entitlements           -> [{key, plan, override, effective}]      orgs.read
//   PUT    /api/platform/orgs/:id/overrides/:key {on?|limit?, reason, expiresAt?, confirm?}         features.manage
//   DELETE /api/platform/orgs/:id/overrides/:key         -> 204                                      features.manage
//   GET    /api/platform/features                        -> {features, plans, killSwitches}          orgs.read
//   PUT    /api/platform/plans/:plan/features/:key {on, confirm?} or {limit}; a limit: {on:false} = Off  features.manage
//   PUT    /api/platform/switches/:key {enabled, reason}                                            killSwitch
//   GET    /api/platform/staff                           -> {items, health}                 orgs.read (+ service)
//   POST   /api/platform/staff {email, roleKey, orgScope, orgs?, note?} -> 201 the staff member     staff.manage
//   PATCH  /api/platform/staff/:userId {roleKey?, orgScope?, orgs?, note?}                          staff.manage
//   DELETE /api/platform/staff/:userId {reason}                                                     staff.manage
//   GET    /api/platform/audit is served by src/web/audit-routes.js (one route, the same platformAudit service)
// The staff list is read behind platform.orgs.read: holding platform.staff.manage is enough to read it
// (the service checks that), while can() would ask for a passkey step-up for the permission itself.
import { PLATFORM } from './resolvers.js';
import { anyBody, noContent, ok, path, personRoute, queryOf } from './platform-route-kit.js';
import { actorOf } from './tenancy-route-kit.js';
import { supportRoutes } from './support-routes.js';
import { integratorRoutes } from './integrator-routes.js';
import { orgSupportRoutes } from './org-support-routes.js';

const P = (perm) => Object.freeze({ perm: `platform.${perm}`, resource: PLATFORM });
const READ = P('orgs.read');

/**
 * A route whose handler gets (actor, body, params, url) and whose answer is sent as is (status 200 unless
 * given). With a body, the JSON object is read first.
 */
function route(method, template, access, call, { status = 200, body = false, empty = false } = {}) {
  return {
    // The services write their own audit rows, in the change's transaction.
    method, pattern: path(template), access: method === 'GET' ? access : Object.freeze({ ...access, selfAudit: true }),
    handler: personRoute({}, async ({ req, res, params, url, context }) => {
      const input = body ? await anyBody(req, res) : null;
      if (body && !input) return undefined;
      const answer = await call(actorOf(context), input, params, url);
      return empty ? noContent(res) : ok(res, answer, status);
    }),
  };
}

/** PUT /plans/:plan/features/:key: a switch ({on, confirm?}) or a limit ({limit}, or {on:false} for Off). */
const planFeature = (features) => (actor, body, { plan, key }) => (Object.hasOwn(body, 'limit')
  ? features.setPlanLimit(actor, { planKey: plan, featureKey: key, limit: body.limit, ...rest(body, ['limit']) })
  : features.setPlanSwitch(actor, { ...body, planKey: plan, featureKey: key }));
const rest = (body, keys) => Object.fromEntries(Object.entries(body).filter(([k]) => !keys.includes(k)));

/**
 * @typedef {{ orgs: ReturnType<typeof import('../platform/orgs.js').createOrgsService>,
 *   deletion: ReturnType<typeof import('../platform/org-deletion.js').createOrgDeletion>,
 *   features: ReturnType<typeof import('../platform/features.js').createFeaturesService>,
 *   staff: ReturnType<typeof import('../platform/staff.js').createStaffService> }} PlatformRouteDeps
 */

/** @param {PlatformRouteDeps} deps @returns {import('./http-utils.js').Route[]} */
export function platformRoutes({ orgs, deletion, features, staff }) {
  const orgRoutes = [
    route('GET', '/api/platform/orgs', READ, (a, _b, _p, url) => orgs.list(a, queryOf(url, { numbers: ['limit'] }))),
    route('POST', '/api/platform/orgs', P('orgs.manage'), (a, b) => orgs.create(a, b), { status: 201, body: true }),
    route('GET', '/api/platform/orgs/:id', READ, (a, _b, p) => orgs.get(a, p.id)),
    route('GET', '/api/platform/orgs/:id/members', READ,
      (a, _b, p, url) => orgs.members(a, p.id, queryOf(url, { numbers: ['limit'] }))),
    route('PATCH', '/api/platform/orgs/:id', P('orgs.manage'), (a, b, p) => orgs.update(a, p.id, b), { body: true }),
    route('DELETE', '/api/platform/orgs/:id', P('orgs.delete'), (a, b, p) => deletion.schedule(a, p.id, b), { body: true }),
    route('POST', '/api/platform/orgs/:id/restore', P('orgs.manage'), (a, b, p) => deletion.restore(a, p.id, b), { body: true }),
  ];
  const featureRoutes = [
    route('GET', '/api/platform/features', READ, (a) => features.catalogue(a)),
    route('GET', '/api/platform/orgs/:id/entitlements', READ, (a, _b, p) => features.orgEntitlements(a, p.id)),
    route('PUT', '/api/platform/orgs/:id/overrides/:key', P('features.manage'),
      (a, b, p) => features.setOrgOverride(a, { ...b, orgId: p.id, featureKey: p.key }), { body: true }),
    route('DELETE', '/api/platform/orgs/:id/overrides/:key', P('features.manage'),
      (a, _b, p) => features.clearOrgOverride(a, { orgId: p.id, featureKey: p.key }), { empty: true }),
    route('PUT', '/api/platform/plans/:plan/features/:key', P('features.manage'), planFeature(features), { body: true }),
    route('PUT', '/api/platform/switches/:key', P('killSwitch'),
      (a, b, p) => features.setKillSwitch(a, { ...b, featureKey: p.key }), { body: true }),
  ];
  const staffRoutes = [
    route('GET', '/api/platform/staff', READ, (a) => staff.list(a)),
    route('POST', '/api/platform/staff', P('staff.manage'), (a, b) => staff.grant(a, b), { status: 201, body: true }),
    route('PATCH', '/api/platform/staff/:userId', P('staff.manage'), (a, b, p) => staff.update(a, p.userId, b), { body: true }),
    route('DELETE', '/api/platform/staff/:userId', P('staff.manage'), (a, b, p) => staff.revoke(a, p.userId, b), { body: true }),
  ];
  return [...orgRoutes, ...featureRoutes, ...staffRoutes];
}

/**
 * Every route of the PLAT lane, for the composition root to mount (identity's extraRoutes, or app.js):
 * the console, support sessions and the banner, an integrator's customers, and the org's side of support.
 * @param {PlatformRouteDeps & import('./support-routes.js').SupportRouteDeps & {
 *   fleet: ReturnType<typeof import('../platform/fleet.js').createFleetService>,
 *   orgSupport: ReturnType<typeof import('../platform/org-support.js').createOrgSupport>,
 *   approvals: ReturnType<typeof import('../platform/approvals.js').createOrgApprovals> }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function allPlatformRoutes(deps) {
  return [
    ...platformRoutes(deps),
    ...supportRoutes(deps),
    ...integratorRoutes(deps),
    ...orgSupportRoutes({ support: deps.orgSupport, approvals: deps.approvals }),
  ];
}
