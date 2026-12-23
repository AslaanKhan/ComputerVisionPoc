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
  /** The integrator's routes act in that org, which may not be the active one (the switcher). */
  const inOrg = (id) => ({ headers: { 'X-Nvr-Org': String(id) } });
  return Object.freeze({
    /** @returns {Promise<{ capabilities: object }>} */
    setActiveOrg: (orgId) => request('PUT', 'api/me/active-org', { orgId }),
    children: async (orgId) => itemsOf(await request('GET', `${org(orgId)}/children`, undefined, inOrg(orgId))),
    /** Opens a customer org read-only: {reason, minutes} -> 201 {session} (+ the session cookie). */
    enterChild: (orgId, childId, body) => request('POST', `${org(orgId)}/children/${enc(childId)}/enter`, body,
      inOrg(orgId)),
    /** A new customer org and its Owner's invitation: 201 {org, invitation: {id, email, link, expiresAt}}. */
    createChild: (orgId, input) => request('POST', `${org(orgId)}/children`, input, inOrg(orgId)),
    /** A customer's feature, within the integrator's own: {on?|limit?, reason, expiresAt?, confirm?} → {orgId, writes}. */
    setChildOverride: (orgId, childId, key, body) => request('PUT', `${org(orgId)}/children/${enc(childId)}/overrides/${enc(key)}`, body, inOrg(orgId)),
    clearChildOverride: (orgId, childId, key) => request('DELETE', `${org(orgId)}/children/${enc(childId)}/overrides/${enc(key)}`, undefined, inOrg(orgId)),
    /** {items: [{org, recorders, health: {recorders, online, offline, cameras, lastSeenAt}|null}], totals}. */
    fleet: (orgId) => request('GET', `${org(orgId)}/fleet`, undefined, inOrg(orgId)),
    shared: async () => itemsOf(await request('GET', 'api/me/shared')),
    /** The signed-in person: {user, orgs: [{id, name, kind, role, isActive}]}. */
    me: () => request('GET', 'api/me'),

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

    sites: async (orgId) => itemsOf(await request('GET', `${org(orgId)}/sites`)),
    createSite: (orgId, input) => request('POST', `${org(orgId)}/sites`, input),
    updateSite: (orgId, id, input) => request('PATCH', `${org(orgId)}/sites/${enc(id)}`, input),
    deleteSite: (orgId, id) => request('DELETE', `${org(orgId)}/sites/${enc(id)}`),
    /** Moves a recorder to another site of the same org. */
    moveRecorder: (nvrId, siteId) => request('PUT', `api/nvrs/${enc(nvrId)}/site`, { siteId }),
    /** Where a recorder may be handed over to: { items: [{ org, sites }], inPlan }. */
    transferTargets: (nvrId) => request('GET', `api/nvrs/${enc(nvrId)}/transfer-targets`),
    /** Hands a recorder to a site of another org (an integrator's customer, or by platform staff). */
    transferRecorder: (nvrId, toOrgId, toSiteId) => request('POST', `api/nvrs/${enc(nvrId)}/transfer`, { toOrgId, toSiteId }),
    recorders: async () => itemsOf(await request('GET', 'api/nvrs')),

    /** The feature catalogue (names, categories, units) for the active org; platform-only ones left out. */
    featureCatalogue: async () => itemsOf(await request('GET', 'api/features')),

    /** How much of each limit the org uses now: { 'limit.recorders': 2, … }. */
    usage: async (orgId) => (await request('GET', `${org(orgId)}/usage`))?.used ?? {},

    /** The org itself: name and security settings. */
    org: (orgId) => request('GET', org(orgId)),
    updateOrg: (orgId, input) => request('PATCH', org(orgId), input),
    supportSessions: async (orgId) => itemsOf(await request('GET', `${org(orgId)}/support-sessions`)),
    endSupportSession: (orgId, id, reason) => request('POST', `${org(orgId)}/support-sessions/${enc(id)}/end`, reason ? { reason } : {}),
    approvalRequests: async (orgId) => itemsOf(await request('GET', `${org(orgId)}/approval-requests`)),
    decideApproval: (orgId, id, approve, note) => request('POST', `${org(orgId)}/approval-requests/${enc(id)}/${approve ? 'approve' : 'deny'}`, note ? { note } : {}),

    /** A recorder's cameras ({cameraNo, name, uuid?}); uuid is the camera's id for grants. */
    cameras: async (nvrId) => (await request('GET', `api/nvrs/${enc(nvrId)}/cameras`))?.cameras ?? [],
    grants: async (orgId) => itemsOf(await request('GET', `${org(orgId)}/grants`)),
    createGrant: (orgId, input) => request('POST', `${org(orgId)}/grants`, input),
    updateGrant: (orgId, id, input) => request('PATCH', `${org(orgId)}/grants/${enc(id)}`, input),
    revokeGrant: (orgId, id) => request('DELETE', `${org(orgId)}/grants/${enc(id)}`),
    /** Share with an account outside the org by its email: a grant, or an invitation to sign up first. */
    shareEmail: (orgId, input) => request('POST', `${org(orgId)}/share-email`, input),

    /** The sites, recorders and cameras that can be chosen, from the database (no recorder is asked). */
    places: (orgId) => request('GET', `${org(orgId)}/places`),
    /** Role, new shares and shares to take away for a member or a group, all or nothing: → {subject, grants, added, revoked}. */
    giveAccess: (orgId, input) => request('POST', `${org(orgId)}/access`, input),
    /** What a member may do here and where each right comes from (rights only). */
    memberAccess: (orgId, userId) => request('GET', `${org(orgId)}/members/${enc(userId)}/access`),

    links: async (orgId) => itemsOf(await request('GET', `${org(orgId)}/share-links`)),
    /** → {id, url}; the url is shown once. */
    createLink: (orgId, input) => request('POST', `${org(orgId)}/share-links`, input),
    revokeLink: (orgId, id) => request('DELETE', `${org(orgId)}/share-links/${enc(id)}`),
    /** Saved wall views ({views: [{id, name, …}]}), for a guest link to a view. */
    views: async () => (await request('GET', 'api/views'))?.views ?? [],

    groups: async (orgId) => itemsOf(await request('GET', `${org(orgId)}/groups`)),
    createGroup: (orgId, input) => request('POST', `${org(orgId)}/groups`, input),
    updateGroup: (orgId, id, input) => request('PATCH', `${org(orgId)}/groups/${enc(id)}`, input),
    deleteGroup: (orgId, id) => request('DELETE', `${org(orgId)}/groups/${enc(id)}`),
    setGroupMembers: (orgId, id, userIds) => request('PUT', `${org(orgId)}/groups/${enc(id)}/members`, { userIds }),

    /** @param {{ from?: string, to?: string, actor?: string, action?: string, resource?: string, cursor?: string }} q */
    audit: (orgId, q = {}) => {
      const params = new URLSearchParams(Object.entries(q).filter(([, v]) => v));
      const qs = params.toString();
      return request('GET', `${org(orgId)}/audit${qs ? `?${qs}` : ''}`);
    },
    /** API keys (apiKeys.manage, a recent sign-in): the list never holds a secret; create answers {id, key} once. */
    apiKeys: async (orgId) => itemsOf(await request('GET', `${org(orgId)}/api-keys`)),
    createApiKey: (orgId, input) => request('POST', `${org(orgId)}/api-keys`, input),
    revokeApiKey: (orgId, id) => request('DELETE', `${org(orgId)}/api-keys/${enc(id)}`),

    /** The CSV address (a plain download link). */
    auditExportUrl: (orgId, { from, to }) => `${org(orgId)}/audit/export?${new URLSearchParams({ from, to })}`,
  });
}
