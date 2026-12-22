// Where a principal's rights at a resource come from (spec §8.2, `rightsAt`): each source gives a set of
// permissions on one node of the tree, with the constraints of the grant that gave it. Which of them are
// active now is decided by constraints.js; this module only collects them.

import { isOnPath } from './tree.js';

/**
 * @typedef {{ id: string, orgId: string, subjectType: 'user'|'group'|'org', subjectId: string,
 *   node: { type: string, id: string }, perms: ReadonlySet<string>, validFrom?: unknown, validUntil?: unknown,
 *   schedule?: unknown, ipAllow?: string[]|null, playbackMaxDays?: number|null, revokedAt?: unknown }} Grant
 */
/**
 * @typedef {{ source: 'membership'|'user'|'group'|'org', perms: ReadonlySet<string>|Set<string>,
 *   grant: Grant|null }} RightSource  grant: null for sources without constraints of their own.
 */

/**
 * The rights a user holds at `path` in the snapshot's org, from membership and grants.
 * @param {string} userId
 * @param {readonly { type: string, id: string }[]} path
 * @param {import('./can.js').PolicySnapshot} snap
 * @returns {RightSource[]}
 */
export function userSources(userId, path, snap) {
  const sources = [];
  const m = snap.membership;
  if (m && m.status === 'active' && m.userId === userId) {
    sources.push({ source: 'membership', perms: m.perms, grant: null });
  }
  for (const g of snap.grants ?? []) {
    if (g.orgId !== snap.org.id || g.revokedAt || !isOnPath(path, g.node)) continue;
    const perms = grantPerms(g, userId, snap);
    if (perms) sources.push({ source: g.subjectType, perms, grant: g });
  }
  return sources;
}

function grantPerms(g, userId, snap) {
  switch (g.subjectType) {
    case 'user': return g.subjectId === userId ? g.perms : null;
    case 'group': return snap.groupIds?.has(g.subjectId) ? g.perms : null;
    case 'org': {
      // The receiving org decides who among its people uses the grant: grant role ∩ the user's role there.
      const own = snap.subjectOrgPerms?.get(g.subjectId);
      return own ? new Set([...g.perms].filter((p) => own.has(p))) : null;
    }
    default: return null;
  }
}
