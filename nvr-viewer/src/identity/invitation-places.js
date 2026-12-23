// The places waiting on a pending invitation (invitation-access.js), for the admin's list and for cancelling:
// their names, whether they are still here, and who may take them back. In the caller's transaction.
import { assertCanGive, readRole } from '../tenancy/delegation.js';
import { RESOURCE_COLUMN, inputResourceRef, limitsFor } from '../tenancy/grant-shape.js';

/** Cancelling: each place that is still here must be one the actor could give (as revoking a grant asks). */
export async function assertMayTouch(actor, q, orgId, access) {
  for (const place of access ?? []) {
    const ref = inputResourceRef(orgId, place.resource);
    const role = actor.snapshot.tree?.pathOf(ref) ? await readRole(q, orgId, place.roleId) : null;
    if (role) assertCanGive(actor, role.permissions, ref);
  }
}

const TABLES = Object.freeze({ site: 'app.sites', recorder: 'app.recorders', camera: 'app.cameras' });
const LIMITS = Object.freeze(['validFrom', 'validUntil', 'schedule', 'ipAllow', 'playbackMaxDays', 'note']);

/** The names of the places and roles of some invitations: "camera:<id>" or "role:<id>" -> name. */
async function namesOf(q, orgId, places) {
  const names = new Map();
  const read = async (kind, sql, ids) => {
    if (ids.length === 0) return;
    const { rows } = await q.query(sql, [orgId, [...new Set(ids)]]);
    rows.forEach((r) => names.set(`${kind}:${r.id}`, r.name));
  };
  for (const [type, table] of Object.entries(TABLES)) {
    await read(type, `select id, name from ${table} where org_id = $1 and id = any($2::uuid[])`,
      places.filter((p) => p.resource.type === type).map((p) => p.resource.id));
  }
  await read('role', 'select id, name from app.roles where (org_id is null or org_id = $1) and id = any($2::uuid[])',
    places.map((p) => p.roleId));
  return names;
}

/**
 * The places of invitation rows as the admin sees them, in the rows' order; undefined for an invitation
 * without them. here: false once the place is no longer in the org (accepting will be refused).
 * @param {{ access: object[]|null }[]} rows @param {boolean} all  may they manage shares? (limitsFor)
 */
export async function describeAccess(q, orgId, rows, all) {
  const names = await namesOf(q, orgId, rows.flatMap((r) => r.access ?? []));
  const view = (p) => {
    const key = `${p.resource.type}:${p.resource.id}`;
    return Object.freeze({ resource: { ...p.resource, name: names.get(key) ?? null },
      here: !RESOURCE_COLUMN[p.resource.type] || names.has(key),
      role: { id: p.roleId, name: names.get(`role:${p.roleId}`) ?? null },
      ...limitsFor(p, LIMITS, all) });
  };
  return rows.map((r) => (r.access ? Object.freeze(r.access.map(view)) : undefined));
}
