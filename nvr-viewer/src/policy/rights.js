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
import { hasSecondFactor, staffCoversOrg, staffHolds } from './platform.js';
import { PERMISSIONS } from './permissions.js';
import { frozenSet, ownValue } from './frozen.js';

/**
 * @typedef {{ id: string, orgId: string, subjectType: 'user'|'group'|'org', subjectId: string,
 *   node: { type: string, id: string }, perms: ReadonlySet<string>, validFrom?: unknown, validUntil?: unknown,
 *   schedule?: unknown, ipAllow?: string[]|null, playbackMaxDays?: number|null, revokedAt?: unknown }} Grant
 */
/**
 * @typedef {{ source: 'membership'|'user'|'group'|'org'|'staff'|'integrator'|'apiKey'|'shareLink',
 *   perms: ReadonlySet<string>, grant: object|null, until?: number|null }} RightSource
 *   grant: the constraints of the source (null: none of its own); until: when a constraint-free source ends.
 */

/** The only permissions a guest link can ever carry (spec §3.8, share_links.permissions). */
export const SHARE_LINK_PERMS = frozenSet(['live.view', 'playback.view', 'exports.download',
  'evidence.download']);

/**
 * What each kind of link may carry (share_links.resource_type). A camera or view link holds its permissions
 * on its camera(s); a clip or evidence link holds its one permission on its own item only (the leaf under
 * the camera it was taken from, tree.js), never on the camera, nor on its other clips or packs.
 */
const LINK_KIND_PERMS = Object.freeze({
  camera: frozenSet(['live.view', 'playback.view']),
  view: frozenSet(['live.view', 'playback.view']),
  clip: frozenSet(['exports.download']),
  evidence: frozenSet(['evidence.download']),
});

/**
 * Management permissions an API key can never hold, whatever its scopes say (decision 2026-12-22);
 * sensitive permissions are excluded too (a key cannot step up).
 */
export const API_KEY_EXCLUDED_PERMS = frozenSet(['members.manage', 'groups.manage', 'roles.manage',
  'grants.manage', 'grants.crossOrg', 'shareLinks.manage', 'apiKeys.manage', 'org.settings', 'org.owner',
  'billing.manage', 'customers.manage', 'support.approve']);

/**
 * May an API key hold this permission? The key-creation route uses it to refuse such scopes up front.
 * @param {string} perm
 * @returns {boolean}
 */
export function apiKeyMayHold(perm) {
  const P = ownValue(PERMISSIONS, perm);
  return Boolean(P) && P.scope === 'org' && !P.isSensitive && !API_KEY_EXCLUDED_PERMS.has(perm);
}

const intersect = (perms, allowed) => new Set([...perms].filter((p) => allowed.has(p)));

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
  if (!live) return null;
  if (isIntegratorEntry(s)) return integratorCovers(s, snap.org) ? s : null;
  // Platform staff act through a support session only with a second factor (as platformCan asks).
  return staffCoversOrg(principal.staff, snap.org) && hasSecondFactor(principal.amr) ? s : null;
}

/** An integrator's own people entering a customer org (§6.4, T7.1), not platform staff. */
export const isIntegratorEntry = (s) => s?.via === 'integrator';
/** A platform staff support session (the only kind exempt from the org IP list and its suspension). */
export const isPlatformSession = (s) => Boolean(s) && !isIntegratorEntry(s);

/**
 * What an integrator's people never bring into a customer org: its ownership and billing, and the
 * integrator-level permissions themselves.
 */
export const INTEGRATOR_EXCLUDED = frozenSet(['org.owner', 'billing.manage', 'customers.manage', 'support.approve']);

/** Only the org's own parent, and only while the person still holds customers.manage there. */
function integratorCovers(s, org) {
  return s.mode === 'enter' && Boolean(org.parentOrgId) && s.parentOrgId === org.parentOrgId
    && Boolean(s.parentPerms?.has?.('customers.manage'));
}

/**
 * Whose org rights a request's snapshot is read for: the target while impersonating (the target's rights,
 * §11.3), otherwise the signed-in user (staff entering keep their own membership, if any, plus the staff
 * source). Null for API keys and guests.
 * @param {import('./can.js').Principal} principal
 * @returns {string|null}
 */
export function snapshotUserOf(principal) {
  if (principal?.kind !== 'user') return null;
  if (principal.support?.mode === 'impersonate') return principal.support.targetUserId ?? null;
  return principal.userId ?? null;
}

function supportOrUserSources(principal, path, ctx, snap) {
  if (!principal.support) return principal.userId ? userSources(principal.userId, path, snap) : [];
  const session = supportSessionFor(principal, ctx, snap);
  const staff = principal.staff;
  if (!session) return [];
  if (isIntegratorEntry(session)) {
    // Their role in the parent integrator, here, minus what only the org's own people hold.
    const perms = frozenSet([...session.parentPerms].filter((p) => !INTEGRATOR_EXCLUDED.has(p)));
    const own = principal.userId ? userSources(principal.userId, path, snap) : [];
    return [...own, { source: 'integrator', perms, grant: null, until: session.expiresAt }];
  }
  if (session.mode === 'impersonate') {
    // The target's rights, computed the same way; the masks are applied by can().
    const ok = staffHolds(staff, 'platform.impersonate') && session.targetUserId;
    return ok ? userSources(session.targetUserId, path, snap) : [];
  }
  if (session.mode !== 'enter' || !staffHolds(staff, 'platform.orgs.enter')) return [];
  const role = getPlatformRole(staff.roleKey);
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
    if (!sharingAllows(g, userId, snap)) continue;
    const perms = grantPerms(g, userId, snap);
    if (perms) sources.push({ source: g.subjectType, perms, grant: g });
  }
  return sources;
}

// A grant works only while the org has the sharing feature behind it (decision 2026-12-22): user and
// group grants need sharing.grants; org grants, and user grants to someone who is not a member here, need
// sharing.crossOrg. Membership roles are not grants and keep working.
// A suspended member keeps nothing: their group grants and their own user grants here are dead (a user
// grant to a member is never a cross-org grant, even while the membership is suspended).
function sharingAllows(g, userId, snap) {
  const on = (key) => snap.entitlements.get(key)?.enabled === true;
  if (g.subjectType === 'org') return on('sharing.crossOrg');
  if (!on('sharing.grants')) return false;
  const m = snap.membership?.userId === userId ? snap.membership : null;
  const active = m?.status === 'active';
  if (g.subjectType === 'group') return active;
  if (g.subjectType !== 'user') return true;
  if (m) return active;
  return on('sharing.crossOrg');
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
  // A key limited to sites holds nothing on the org node itself, only inside those sites. No site list,
  // or an empty one, means the whole org.
  if (key.siteIds?.length && !key.siteIds.includes(path[1]?.id)) return [];
  const perms = new Set([...(key.scopes ?? [])].filter(apiKeyMayHold));
  return [{ source: 'apiKey', perms, grant: { validUntil: key.expiresAt } }];
}

/** The link kinds that share one item, and so hold their permission on that item alone. */
const ITEM_LINK_KINDS = frozenSet(['clip', 'evidence']);

function shareLinkSources(link, path, snap) {
  if (!link || link.orgId !== snap.org.id) return [];
  const kindPerms = ownValue(LINK_KIND_PERMS, link.kind);
  if (!kindPerms) return [];
  // Each ref must resolve to a camera: a link on an org, site or recorder gives nothing.
  const refs = link.resources ?? [link.resource];
  const camera = refs.some((ref) => {
    const last = snap.tree.pathOf(ref)?.at(-1);
    return last?.type === 'camera' && isOnPath(path, last);
  });
  if (!camera || !itemCovered(link, path)) return [];
  const grant = { validFrom: link.validFrom, validUntil: link.validUntil, ipAllow: link.ipAllow };
  return [{ source: 'shareLink', perms: intersect(link.perms ?? [], kindPerms), grant }];
}

// A clip or evidence link reaches only the resource that is its own item (the leaf itself, under the
// link's camera); camera and view links have no item.
function itemCovered(link, path) {
  if (!ITEM_LINK_KINDS.has(link.kind)) return true;
  const item = link.item;
  const leaf = path.at(-1);
  return Boolean(item) && item.type === link.kind && typeof item.id === 'string' && item.id !== ''
    && leaf.type === item.type && leaf.id === item.id;
}
