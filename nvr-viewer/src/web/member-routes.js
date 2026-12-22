// Members of an org (spec §12.2, §12.9): the service (src/tenancy/members.js) authorises itself and keeps
// the last Owner; the access declarations here are what access.js checks first.
//   GET    /api/orgs/:org/members          -> [{user, role, groups: [{id, name}], status, joinedAt, mfa, lastActiveAt}]
//                                             members.read, grants.manage or groups.manage
//   PATCH  /api/orgs/:org/members/:userId  {roleId} | {status} -> the member, same shape        members.manage
//   DELETE /api/orgs/:org/members/:userId  -> 204; anyone may remove themselves ("Leave")      signed in
// mfa (TOTP set up, or a passkey) comes from src/identity/mfa-summary.js, which alone may read the
// credential tables. lastActiveAt is null until the sessions side can say it (no session data is read here).
import { ok } from './http-utils.js';
import { SIGNED_IN } from './access-constants.js';
import { noContent } from './auth-http.js';
import { actorOf, orgRoute } from './tenancy-route-kit.js';
import { objectBody, onOrg, orgPath, param } from './org-route-kit.js';
import { LIST_PEOPLE_PERMS } from '../tenancy/actor.js';

/** The list is also for whoever manages sharing or groups: their pickers need it (the service checks the same). */
const LIST_ACCESS = Object.freeze({ ...onOrg(LIST_PEOPLE_PERMS[0]), anyOf: LIST_PEOPLE_PERMS.slice(1) });

/**
 * The members with their two-step sign-in status.
 * @param {{ mfaSummaryFor: Function }} mfaSummary @param {string} orgId @param {readonly any[]} members
 */
async function withMfa(mfaSummary, orgId, members) {
  const ids = members.map((m) => m.user.id);
  const summary = members.length ? await mfaSummary.mfaSummaryFor(orgId, ids) : {};
  // When each member last used the app (their own sessions, not support ones): identity/mfa-summary.js.
  const last = members.length && typeof mfaSummary.lastActiveFor === 'function' ? await mfaSummary.lastActiveFor(orgId, ids) : {};
  return members.map((m) => {
    const s = summary[m.user.id];
    return Object.freeze({ ...m, mfa: Boolean(s && (s.totp || s.passkeys > 0)), lastActiveAt: last[m.user.id] ?? null });
  });
}

/**
 * @param {{ members: ReturnType<typeof import('../tenancy/members.js').createMembersService>,
 *   mfaSummary: ReturnType<typeof import('../identity/mfa-summary.js').createMfaSummary> }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function memberRoutes({ members, mfaSummary }) {
  if (!members || typeof mfaSummary?.mfaSummaryFor !== 'function') throw new TypeError('member routes need members and mfaSummary');
  const LIST = orgPath('/members');
  const ONE = orgPath('/members/:userId');
  return [
    { method: 'GET', pattern: LIST, access: LIST_ACCESS,
      handler: orgRoute(async ({ res, params, context }) => ok(res,
        await withMfa(mfaSummary, params.org, await members.list(actorOf(context))))) },
    { method: 'PATCH', pattern: ONE, access: onOrg('members.manage'),
      handler: orgRoute(async ({ req, res, params, context }) => {
        const body = await objectBody(req, res);
        if (!body) return undefined;
        const member = await members.patch(actorOf(context), param(params, 'userId'), body);
        return ok(res, (await withMfa(mfaSummary, params.org, [member]))[0]);
      }) },
    // Leaving needs no permission; removing someone else is checked by the service (members.manage).
    { method: 'DELETE', pattern: ONE, access: SIGNED_IN,
      handler: orgRoute(async ({ res, params, context }) => {
        await members.remove(actorOf(context), param(params, 'userId'));
        return noContent(res);
      }) },
  ];
}
