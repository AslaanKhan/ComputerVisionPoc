// From "what they can do" to a role: a grant points at a role, so a list of permissions becomes the role that
// holds exactly those (a built-in first, then the org's own), or a new custom role named after them. Never a
// role with more, even when the extra permissions do nothing on today's plan: they would start working after
// an upgrade. Making a role needs roles.manage and the plan's custom roles, as on the Roles page.

import { can } from '../policy/can.js';
import { PLACES_ONLY } from '../policy/roles.js';
import { orgIdOf, orgRef } from './actor.js';
import { TenancyError } from './errors.js';
import { createRoleIn } from './roles.js';

const NAME_MAX = 60;
const MADE_FOR = 'Made while giving someone access.';
/** The words a new role's name is made of, by the permission that stands for each. */
const WORDS = Object.freeze([
  ['live.view', 'Live'], ['live.audio', 'sound'], ['live.hd', 'full quality'], ['ptz.control', 'move camera'],
  ['talk.use', 'talk'], ['clips.record', 'record clips'], ['playback.view', 'recordings'],
  ['exports.download', 'download'], ['bookmarks.write', 'bookmarks'], ['evidence.create', 'evidence'],
  ['alerts.view', 'alerts'], ['health.view', 'health'], ['settings.write', 'change settings'],
]);

/** "Live, sound, move camera"; "Custom access" when no word fits. Pure. @param {readonly string[]} permissions */
export function roleNameFor(permissions) {
  const words = WORDS.filter(([perm]) => permissions.includes(perm)).map(([, word]) => word);
  const name = words.join(', ');
  if (!name || name.length > NAME_MAX - 4) return 'Custom access';
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** The id of the role with exactly these (sorted) permissions, or null. */
async function exactRole(q, orgId, permissions) {
  const { rows } = await q.query(`select r.id from app.roles r
    where r.scope = 'org' and (r.org_id is null or r.org_id = $1)
      and (select count(*) from app.role_permissions p where p.role_id = r.id) = cardinality($2::text[])
      and not exists (select 1 from app.role_permissions p where p.role_id = r.id and p.permission <> all($2::text[]))
    order by r.is_builtin desc, r.created_at, r.id limit 1`, [orgId, permissions]);
  return rows[0]?.id ?? null;
}

async function freeName(q, orgId, wanted) {
  const { rows } = await q.query('select lower(name) as name from app.roles where org_id = $1 or org_id is null', [orgId]);
  const taken = new Set(rows.map((r) => r.name));
  let name = wanted;
  for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${wanted} ${n}`;
  return name;
}

async function roleFor(deps, actor, q, permissions) {
  const orgId = orgIdOf(actor);
  const found = await exactRole(q, orgId, permissions);
  if (found) return found;
  if (!can(actor.principal, 'roles.manage', orgRef(actor), actor.ctx, actor.snapshot).allow) {
    throw new TenancyError('NO_MATCHING_ROLE', { status: 403,
      message: 'No role here has exactly these actions, and you cannot make a new one. Choose one of the roles instead.' });
  }
  const name = await freeName(q, orgId, roleNameFor(permissions));
  return (await createRoleIn(deps, actor, q, { name, description: MADE_FOR, permissions })).id;
}

/**
 * The places with a roleId each, in the caller's transaction (a role made here goes if the rest fails).
 * @param {readonly { roleId?: string, permissions?: string[] }[]} access
 */
export async function withRoles(deps, actor, q, access) {
  const out = [];
  // One after the other: a role made for one place is found again for the next.
  for (const { permissions, ...place } of access) {
    out.push(permissions ? { ...place, roleId: await roleFor(deps, actor, q, permissions) } : place);
  }
  return out;
}

/** The built-in role that gives nothing across the org. @returns {Promise<string>} */
export async function placesOnlyRoleId(q) {
  const { rows } = await q.query('select id from app.roles where org_id is null and key = $1', [PLACES_ONLY]);
  if (!rows[0]) throw new Error('the built-in role places_only is missing: the catalogue sync has not run');
  return rows[0].id;
}
