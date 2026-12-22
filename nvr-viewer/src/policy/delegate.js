// No one gives more than they hold (spec §12.3): a role someone assigns, a grant, a share link or an API key
// must be a subset of the giver's own rights where it applies. One function, so the member, role and grant
// routes (T3.12, T6.3) all judge it the same way. Pure.

import { getPermission } from './permissions.js';

/**
 * @typedef {Readonly<{ ok: boolean, missing: readonly string[] }>} DelegationCheck
 *   missing: the asked permissions the giver does not hold, in the order asked, without repeats.
 */

/**
 * @param {ReadonlySet<string>} principalRights  the giver's permissions at the node the role or grant covers
 *   (for a role: at the org)
 * @param {Iterable<string>} wanted  the permissions of the role or grant being given
 * @returns {DelegationCheck}  throws on an unknown permission (a programming error)
 */
export function canDelegate(principalRights, wanted) {
  const missing = [];
  for (const perm of new Set(wanted)) {
    // Platform permissions are held only through platform_staff: no org role or grant can carry one.
    const givable = getPermission(perm).scope === 'org' && principalRights.has(perm);
    if (!givable) missing.push(perm);
  }
  return Object.freeze({ ok: missing.length === 0, missing: Object.freeze(missing) });
}
