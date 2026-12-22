/**
 * The platform console's requests (spec §12.4, as the UI uses them in §12.9). Every call goes through
 * api.js `request`, so sign-in, step-up (passkey or the TOTP stand-in) and the policy header work as
 * everywhere else.
 */
import { itemsOf } from '../org/org-api.js';

const enc = encodeURIComponent;
const query = (params) => {
  const pairs = Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '');
  return pairs.length ? `?${new URLSearchParams(pairs).toString()}` : '';
};

/** The server's largest page of orgs, and how many pages allOrgs reads at most (10,000 orgs). */
const ORGS_PAGE = 200;
const ALL_ORGS_MAX_PAGES = 50;

/** @param {(method: string, url: string, body?: any, opts?: object) => Promise<any>} request */
export function createPlatformApi(request) {
  return Object.freeze({
    /** @param {{ q?: string, kind?: string, plan?: string, status?: string, parentId?: string, cursor?: string }} filter */
    orgs: async (filter = {}) => {
      const answer = await request('GET', `api/platform/orgs${query(filter)}`);
      return { items: itemsOf(answer), nextCursor: answer?.nextCursor ?? null };
    },
    org: (id) => request('GET', `api/platform/orgs/${enc(id)}`),
    /**
     * Every org, page after page (the server gives at most 200 a page). Throws if a page fails, so a
     * caller never works from part of the list.
     */
    allOrgs: async (filter = {}) => {
      const all = [];
      let cursor;
      for (let page = 0; page < ALL_ORGS_MAX_PAGES; page += 1) {
        const answer = await request('GET', `api/platform/orgs${query({ ...filter, limit: ORGS_PAGE, cursor })}`);
        all.push(...itemsOf(answer));
        cursor = answer?.nextCursor ?? null;
        if (!cursor) return all;
      }
      throw new Error('There are too many organisations to list here.');
    },
    createOrg: (input) => request('POST', 'api/platform/orgs', input),
    updateOrg: (id, input) => request('PATCH', `api/platform/orgs/${enc(id)}`, input),
    /** Starts the 30-day grace: {confirmSlug, reason, confirmProtected?}. */
    deleteOrg: (id, input) => request('DELETE', `api/platform/orgs/${enc(id)}`, input),
    restoreOrg: (id, input) => request('POST', `api/platform/orgs/${enc(id)}/restore`, input),

    features: () => request('GET', 'api/platform/features'),
    setPlanSwitch: (plan, key, body) => request('PUT', `api/platform/plans/${enc(plan)}/features/${enc(key)}`, body),
    setKillSwitch: (key, body) => request('PUT', `api/platform/switches/${enc(key)}`, body),

    /**
     * An org's members, to pick whom to "view as": {items: [{userId, name, email, roleKey, roleName,
     * status}], truncated}. @param {{ q?: string, limit?: number }} [filter]
     */
    orgMembers: async (orgId, filter = {}) => {
      const answer = await request('GET', `api/platform/orgs/${enc(orgId)}/members${query(filter)}`);
      return { items: itemsOf(answer), truncated: answer?.truncated === true };
    },

    entitlements: async (orgId) => itemsOf(await request('GET', `api/platform/orgs/${enc(orgId)}/entitlements`)),
    setOverride: (orgId, key, body) => request('PUT', `api/platform/orgs/${enc(orgId)}/overrides/${enc(key)}`, body),
    clearOverride: (orgId, key) => request('DELETE', `api/platform/orgs/${enc(orgId)}/overrides/${enc(key)}`),

    staff: () => request('GET', 'api/platform/staff'),
    addStaff: (input) => request('POST', 'api/platform/staff', input),
    updateStaff: (userId, input) => request('PATCH', `api/platform/staff/${enc(userId)}`, input),
    removeStaff: (userId, input) => request('DELETE', `api/platform/staff/${enc(userId)}`, input),

    /** The platform audit log: {from?, to?, actor?, action?, resource?, limit?, cursor?} → {items (with orgId), nextCursor}. */
    audit: (filter = {}) => request('GET', `api/platform/audit${query(filter)}`),

    supportSessions: async (filter = {}) => {
      const answer = await request('GET', `api/platform/support-sessions${query(filter)}`);
      return { items: itemsOf(answer), nextCursor: answer?.nextCursor ?? null };
    },
    startSupport: (input) => request('POST', 'api/platform/support-sessions', input),
    endSupport: (id) => request('POST', `api/platform/support-sessions/${enc(id)}/end`, {}),
  });
}
