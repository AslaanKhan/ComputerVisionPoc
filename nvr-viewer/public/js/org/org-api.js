/**
 * The org routes of spec §12.1–§12.3 the org pages use: switching org, members, invitations, roles,
 * the permission catalogue and the audit log. Every call goes through the app's request function, so
 * sign-in, step-up and the policy header are handled as everywhere else.
 *
 * Assumed where the spec gives no shape (in the UI lane's report):
 * - invitations and resends answer { …invitation, emailed: boolean, link?: string };
 * - POST /api/orgs/:org/members/:userId/reset-link answers { link, expiresAt } (identity's issueResetLink);
 * - a role PATCH sends If-Match: <updatedAt> (409 STALE when someone else saved first).
 */

const enc = encodeURIComponent;

/** A list answer, as { items } or a bare array. @returns {any[]} */
export const itemsOf = (data) => (Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : []);

/**
 * @param {(method: string, url: string, body?: unknown, opts?: object) => Promise<any>} request
 */
export function createOrgApi(request) {
  const org = (id) => `api/orgs/${enc(id)}`;
  return Object.freeze({
    /** @returns {Promise<{ capabilities: object }>} */
    setActiveOrg: (orgId) => request('PUT', 'api/me/active-org', { orgId }),
    children: async (orgId) => itemsOf(await request('GET', `${org(orgId)}/children`)),
    shared: async () => itemsOf(await request('GET', 'api/me/shared')),

    members: async (orgId) => itemsOf(await request('GET', `${org(orgId)}/members`)),
    updateMember: (orgId, userId, patch) => request('PATCH', `${org(orgId)}/members/${enc(userId)}`, patch),
    removeMember: (orgId, userId) => request('DELETE', `${org(orgId)}/members/${enc(userId)}`),
    resetLink: (orgId, userId) => request('POST', `${org(orgId)}/members/${enc(userId)}/reset-link`, {}),

    invitations: async (orgId) => itemsOf(await request('GET', `${org(orgId)}/invitations`)),
    invite: (orgId, input) => request('POST', `${org(orgId)}/invitations`, input),
    resendInvite: (orgId, id) => request('POST', `${org(orgId)}/invitations/${enc(id)}/resend`, {}),
    revokeInvite: (orgId, id) => request('DELETE', `${org(orgId)}/invitations/${enc(id)}`),

    roles: async (orgId) => itemsOf(await request('GET', `${org(orgId)}/roles`)),
    createRole: (orgId, input) => request('POST', `${org(orgId)}/roles`, input),
    updateRole: (orgId, id, input, updatedAt) => request('PATCH', `${org(orgId)}/roles/${enc(id)}`, input,
      { headers: updatedAt ? { 'If-Match': updatedAt } : {} }),
    deleteRole: (orgId, id) => request('DELETE', `${org(orgId)}/roles/${enc(id)}`),
    permissions: async () => itemsOf(await request('GET', 'api/permissions')),

    /** @param {{ from?: string, to?: string, actor?: string, action?: string, resource?: string, cursor?: string }} q */
    audit: (orgId, q = {}) => {
      const params = new URLSearchParams(Object.entries(q).filter(([, v]) => v));
      const qs = params.toString();
      return request('GET', `${org(orgId)}/audit${qs ? `?${qs}` : ''}`);
    },
    /** The CSV address (a plain download link). */
    auditExportUrl: (orgId, { from, to }) => `${org(orgId)}/audit/export?${new URLSearchParams({ from, to })}`,
  });
}
