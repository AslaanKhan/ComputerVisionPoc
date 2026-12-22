// The org's side of support (spec §11.2, §11.4, §12.3): who entered, ending a session, and the approval
// requests when the org wants to approve support access first. Never inside a support session: support
// must not approve or end its own access.
//   GET  /api/orgs/:org/support-sessions?live&limit     -> {items}       support.approve, Owner or audit.read
//   POST /api/orgs/:org/support-sessions/:id/end {reason?} -> the session        support.approve or Owner
//   GET  /api/orgs/:org/approval-requests?status        -> [request]                        support.approve
//   POST /api/orgs/:org/approval-requests/:id/approve {note?} -> the request              support.approve
//   POST /api/orgs/:org/approval-requests/:id/deny {note?}    -> the request              support.approve
import { ORG } from './resolvers.js';
import { anyBody, ok, path, personRoute, queryOf } from './platform-route-kit.js';
import { actorOf, sameOrg } from './tenancy-route-kit.js';

// Never inside a support session (noSupport); the services audit their changes (selfAudit). Owner first: its
// refusal is the one given when no alternative allows.
const APPROVE = Object.freeze({ perm: 'support.approve', resource: ORG, selfAudit: true, noSupport: true });
const SEE_SUPPORT = Object.freeze({ perm: 'org.owner', anyOf: ['support.approve', 'audit.read'], resource: ORG, selfAudit: true, noSupport: true });
const END_SUPPORT = Object.freeze({ perm: 'org.owner', anyOf: ['support.approve'], resource: ORG, selfAudit: true, noSupport: true });

/** A person outside any support session, in the org the path names. */
const orgSideRoute = (handler) => personRoute({ noSupport: true }, async (arg) => {
  if (!sameOrg(arg.params, arg.context, arg.res)) return undefined;
  return handler(arg);
});

/**
 * @param {{ support: ReturnType<typeof import('../platform/org-support.js').createOrgSupport>,
 *   approvals: ReturnType<typeof import('../platform/approvals.js').createOrgApprovals> }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function orgSupportRoutes({ support, approvals }) {
  const decide = (verb) => ({
    method: 'POST', pattern: path(`/api/orgs/:org/approval-requests/:id/${verb}`), access: APPROVE,
    handler: orgSideRoute(async ({ req, res, params, context }) => {
      const body = await anyBody(req, res);
      if (!body) return undefined;
      return ok(res, await approvals[verb](actorOf(context), params.id, body));
    }),
  });
  return [
    { method: 'GET', pattern: path('/api/orgs/:org/support-sessions'), access: SEE_SUPPORT,
      handler: orgSideRoute(async ({ res, url, context }) =>
        ok(res, await support.list(actorOf(context), queryOf(url, { numbers: ['limit'], booleans: ['live'] })))) },
    { method: 'POST', pattern: path('/api/orgs/:org/support-sessions/:id/end'), access: END_SUPPORT,
      handler: orgSideRoute(async ({ req, res, params, context }) => {
        const body = await anyBody(req, res);
        if (!body) return undefined;
        return ok(res, await support.end(actorOf(context), params.id, body));
      }) },
    { method: 'GET', pattern: path('/api/orgs/:org/approval-requests'), access: APPROVE,
      handler: orgSideRoute(async ({ res, url, context }) => ok(res, await approvals.list(actorOf(context), queryOf(url)))) },
    decide('approve'),
    decide('deny'),
  ];
}
