// Where a principal's rights at a resource come from (spec §8.2, `rightsAt`): each source gives a set of
// permissions on one node of the tree, with the constraints that limit it (a grant row, or the validity
// and network of a key or link). Which of them are active now is decided by constraints.js; this module
// only collects them.
//
//   membership, user/group/org grants  -> a user, or the target of an impersonation
//   staff "enter"                      -> the platform role's rights when entering, on the org node
//   API key                            -> its scopes on the org node (optionally only some sites)
//   guest link                         -> its permissions on its resource(s)

import { isOnPath } from './tree.js';
import { getPlatformRole } from './roles.js';
import { staffCoversOrg } from './platform.js';
import { PERMISSIONS } from './permissions.js';
import { frozenSet } from './frozen.js';

/**
 * @typedef {{ id: string, orgId: string, subjectType: 'user'|'group'|'org', subjectId: string,
 *   node: { type: string, id: string }, perms: ReadonlySet<string>, validFrom?: unknown, validUntil?: unknown,
 *   schedule?: unknown, ipAllow?: string[]|null, playbackMaxDays?: number|null, revokedAt?: unknown }} Grant
 */
/**
 * @typedef {{ source: 'membership'|'user'|'group'|'org'|'staff'|'apiKey'|'shareLink',
 *   perms: ReadonlySet<string>, grant: object|null, until?: number|null }} RightSource
 *   grant: the constraints of the source (null: none of its own); until: when a constraint-free source ends.
 */

/** The only permissions a guest link can ever carry (spec §3.8, share_links.permissions). */
export const SHARE_LINK_PERMS = frozenSet(['live.view', 'playback.view', 'exports.download',
  'evidence.download']);

const intersect = (perms, allowed) => new Set([...perms].filter((p) => allowed.has(p)));
const isOrgPerm = (p) => PERMISSIONS[p]?.scope === 'org';

/**
 * @param {import('./can.js').Principal} principal
 * @param {readonly { type: string, id: string }[]} path
 * @param {{ now: number }} ctx
 * @param {import('./can.js').PolicySnapshot} snap
 * @returns {RightSource[]}
 */
export function collectSources(principal, path, ctx, snap) {
  switch (principal.kind) {
    case 'user': return supportOrUserSources(principal, path, ctx, snap);
    case 'apiKey': return apiKeySources(principal.apiKey, path, snap);
    case 'guest': return shareLinkSources(principal.shareLink, path, snap);
    default: return [];
  }
}

/**
 * The principal's support session for the snapshot's org, when there is a live one: a signed-in user, a
 * session for this org that has not expired, and a staff record whose scope covers the org.
 * @param {import('./can.js').Principal} principal
 * @param {{ now: number }} ctx
 * @param {import('./can.js').PolicySnapshot} snap
 * @returns {NonNullable<import('./can.js').Principal['support']> | null}
 */
export function supportSessionFor(principal, ctx, snap) {
  const s = principal.kind === 'user' ? principal.support : null;
  const live = s && s.orgId === snap.org.id && Number.isFinite(s.expiresAt) && ctx.now < s.expiresAt;
  return live && staffCoversOrg(principal.staff, snap.org) ? s : null;
}

function supportOrUserSources(principal, path, ctx, snap) {
  if (!principal.support) return principal.userId ? userSources(principal.userId, path, snap) : [];
  const session = supportSessionFor(principal, ctx, snap);
  const staff = principal.staff;
  if (!session) return [];
  if (session.mode === 'impersonate') {
    // The target's rights, computed the same way; the masks are applied by can().
    const ok = staff.platformPerms?.has('platform.impersonate') && session.targetUserId;
    return ok ? userSources(session.targetUserId, path, snap) : [];
  }
  if (session.mode !== 'enter' || !staff.platformPerms?.has('platform.orgs.enter')) return [];
  const role = getPlatformRole(staff.roleKey);
  if (!role) return [];
  const own = principal.userId ? userSources(principal.userId, path, snap) : [];
  return [...own, { source: 'staff', perms: role.enterPerms, grant: null, until: session.expiresAt }];
}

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
      return own ? intersect(g.perms, own) : null;
    }
    default: return null;
  }
}

function apiKeySources(key, path, snap) {
  if (!key || key.orgId !== snap.org.id) return [];
  // A key limited to sites holds nothing on the org node itself, only inside those sites.
  if (key.siteIds?.length && !key.siteIds.includes(path[1]?.id)) return [];
  const perms = new Set([...(key.scopes ?? [])].filter(isOrgPerm));
  return [{ source: 'apiKey', perms, grant: { validUntil: key.expiresAt } }];
}

function shareLinkSources(link, path, snap) {
  if (!link || link.orgId !== snap.org.id) return [];
  const refs = link.resources ?? [link.resource];
  const covered = refs.some((ref) => {
    const linkPath = snap.tree.pathOf(ref);
    return linkPath !== null && isOnPath(path, linkPath[linkPath.length - 1]);
  });
  if (!covered) return [];
  const grant = { validFrom: link.validFrom, validUntil: link.validUntil, ipAllow: link.ipAllow };
  return [{ source: 'shareLink', perms: intersect(link.perms ?? [], SHARE_LINK_PERMS), grant }];
}
