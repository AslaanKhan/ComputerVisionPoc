// No escalation (spec §7.3): what someone gives (a role to a member, a custom role's permissions, a grant)
// must be inside their own rights at that resource. Permissions whose feature the org lacks do nothing
// (layer 2 refuses them), so giving a role that carries them is not an escalation; putting them into a
// custom role is refused, so a role never claims what the plan does not include.

import { checkFeature } from '../policy/can.js';
import { canDelegate } from '../policy/delegate.js';
import { getPermission } from '../policy/permissions.js';
import { heldAt } from './actor.js';
import { TenancyError } from './errors.js';

/** A role's updated_at as an exact string (microseconds), for If-Match. */
export const UPDATED_AT_SQL = `to_char(r.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * @typedef {{ id: string, orgId: string|null, key: string|null, name: string, description: string,
 *   builtin: boolean, updatedAt: string, permissions: string[] }} RoleView
 */

/** @param {import('./actor.js').Actor} actor @param {string} perm */
export const isEntitled = (actor, perm) => checkFeature(actor.snapshot, getPermission(perm).feature) === null;

/**
 * Refuses permissions whose feature the org's plan lacks (for custom roles).
 * @param {import('./actor.js').Actor} actor
 * @param {Iterable<string>} perms
 */
export function assertEntitled(actor, perms) {
  const missing = [...new Set(perms)].filter((p) => !isEntitled(actor, p));
  if (missing.length > 0) throw new TenancyError('NOT_ENTITLED', { details: { permissions: missing } });
}

/**
 * What the actor may give at `res`: the rights they hold there through their membership (or a support
 * or integrator role), never those that come only from a grant. A grant carries its own limits (time,
 * schedule, network, playback days) that what is given away would not keep, so grants are left out.
 * @param {import('./actor.js').Actor} actor
 * @param {import('../policy/tree.js').ResourceRef} [res]
 * @returns {Set<string>}
 */
export function delegableAt(actor, res) {
  const snapshot = Object.freeze({ ...actor.snapshot, grants: Object.freeze([]) });
  return heldAt({ ...actor, snapshot }, res);
}

/**
 * Refuses giving permissions the actor cannot give at `res` (only the ones the org is entitled to count).
 * @param {import('./actor.js').Actor} actor
 * @param {Iterable<string>} perms
 * @param {import('../policy/tree.js').ResourceRef} [res]
 */
export function assertCanGive(actor, perms, res) {
  const wanted = [...perms].filter((p) => isEntitled(actor, p));
  const check = canDelegate(delegableAt(actor, res), wanted);
  if (!check.ok) {
    throw new TenancyError('ESCALATION', { details: { missing: [...check.missing] },
      message: 'You can only give permissions your own role gives you here.' });
  }
}

/**
 * An org role the org may use (a built-in org role or one of its own), with its permissions.
 * @param {import('../db/tx.js').Queryable} q
 * @param {string} orgId
 * @param {string} roleId
 * @param {{ lock?: boolean }} [options]  lock: select the role row for update (custom roles only)
 * @returns {Promise<RoleView|null>}
 */
export async function readRole(q, orgId, roleId, { lock = false } = {}) {
  const { rows } = await q.query(`select r.id, r.org_id, r.key, r.name, r.description, r.is_builtin,
      ${UPDATED_AT_SQL} as updated_at
    from app.roles r where r.id = $1 and r.scope = 'org' and (r.org_id is null or r.org_id = $2)
    ${lock ? 'for update' : ''}`, [roleId, orgId]);
  if (!rows[0]) return null;
  const perms = await q.query('select permission from app.role_permissions where role_id = $1 order by permission',
    [roleId]);
  return toRoleView(rows[0], perms.rows.map((p) => p.permission));
}

/** @returns {RoleView} */
export function toRoleView(row, permissions) {
  return Object.freeze({
    id: row.id, orgId: row.org_id ?? null, key: row.key ?? null, name: row.name, description: row.description,
    builtin: row.is_builtin === true, updatedAt: row.updated_at, permissions: Object.freeze([...permissions]),
  });
}
