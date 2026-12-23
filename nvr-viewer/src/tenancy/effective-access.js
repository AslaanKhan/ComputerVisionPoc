// "See what they see": what one member may do here, on which places, and where each right comes from (their
// role, a share with them, a share with a group they are in). Read-only, and rights only: it reads no video,
// opens no session and never acts as them. The sources are collected by the policy engine's own userSources
// (src/policy/rights.js), so this list and can() cannot disagree about who holds what.

import { can, checkFeature } from '../policy/can.js';
import { validityState } from '../policy/constraints.js';
import { PERMISSIONS, RESOURCE_LEVELS } from '../policy/permissions.js';
import { userSources } from '../policy/rights.js';
import { scheduleState } from '../policy/schedule.js';
import { authorizeAny, checkDeps, notFound, orgIdOf, orgRef, runInOrg } from './actor.js';
import { parseInput } from './errors.js';
import { inputResourceRef, limitsFor } from './grant-shape.js';
import { grantsOfSubject } from './grants.js';
import { uuid } from './validate.js';

const VIEWERS = Object.freeze(['members.manage', 'grants.manage']);
const LIMITS = Object.freeze(['validFrom', 'validUntil', 'schedule', 'ipAllow', 'playbackMaxDays']);

const rank = (type) => RESOURCE_LEVELS.indexOf(type);
/** Does the permission do anything when held on this kind of place? A site permission also acts on its recorders. */
const actsOn = (perm, type) => {
  const level = PERMISSIONS[perm].level === 'site' ? 'recorder' : PERMISSIONS[perm].level;
  return rank(level) >= rank(type);
};

/** Is a share working at this moment? Where they connect from is not known here, so networks are only listed. */
function stateOf(grant, now) {
  const validity = validityState(grant, now);
  if (!validity.ok) return grant.validUntil && validity.until <= now ? 'ended' : 'not_started';
  return grant.schedule && !scheduleState(grant.schedule, now).active ? 'outside_hours' : 'working';
}

const MEMBER_SQL = `select u.display_name, u.email::text as email, m.status, m.role_id, r.name as role_name,
    coalesce((select array_agg(p.permission) from app.role_permissions p where p.role_id = m.role_id), '{}') as perms,
    coalesce((select json_agg(json_build_object('id', g.id, 'name', g.name) order by lower(g.name), g.id)
      from app.group_members gm join app.groups g on g.id = gm.group_id
      where gm.org_id = m.org_id and gm.user_id = m.user_id), '[]'::json) as groups
  from app.memberships m join app.users u on u.id = m.user_id join app.roles r on r.id = m.role_id
  where m.org_id = $1 and m.user_id = $2`;

async function readAll(q, orgId, userId) {
  const { rows: [member] } = await q.query(MEMBER_SQL, [orgId, userId]);
  if (!member) throw notFound();
  const grants = [...await grantsOfSubject(q, orgId, { type: 'user', id: userId })];
  for (const g of member.groups) grants.push(...await grantsOfSubject(q, orgId, { type: 'group', id: g.id }));
  const { rows } = await q.query('select role_id, permission from app.role_permissions where role_id = any($1::uuid[])',
    [[...new Set(grants.map((g) => g.role.id))]]);
  const perms = new Map();
  for (const r of rows) perms.set(r.role_id, new Set([...(perms.get(r.role_id) ?? []), r.permission]));
  const { rows: outside } = await q.query(`select 1 from app.grants where org_id = $1 and subject_type = 'org'
    and revoked_at is null limit 1`, [orgId]);
  return { member, grants, perms, hasOrgShares: outside.length > 0 };
}

/** The member's own policy snapshot: the actor's (same org, plan and tree) with the member's rights in it. */
function snapshotOf(actor, userId, { member, grants, perms }) {
  return Object.freeze({
    ...actor.snapshot, subjectOrgPerms: new Map(), groupIds: new Set(member.groups.map((g) => g.id)),
    membership: { userId, status: member.status, perms: new Set(member.perms) },
    grants: grants.map((g) => ({ ...g, orgId: actor.snapshot.org.id, subjectType: g.subject.type, subjectId: g.subject.id,
      node: g.resource, perms: perms.get(g.role.id) ?? new Set() })),
  });
}

function sourceView(source, { member, placeType, works, now, seesNetworks }) {
  const permissions = Object.keys(PERMISSIONS).filter((p) => source.perms.has(p) && works(p) && actsOn(p, placeType));
  if (source.source === 'membership') {
    return Object.freeze({ kind: 'role', name: member.role_name, role: { id: member.role_id, name: member.role_name },
      on: null, state: 'working', permissions });
  }
  const g = source.grant;
  return Object.freeze({ kind: g.subject.type === 'group' ? 'group' : 'share', name: g.subject.type === 'group' ? g.subject.name : null,
    role: g.role, on: g.resource, grantId: g.id, state: stateOf(g, now), permissions,
    ...limitsFor(g, LIMITS, seesNetworks) });
}

/** One entry per place that has rights of its own; whatever is inside a place has the same rights. */
function placesOf(actor, userId, read) {
  const seesNetworks = can(actor.principal, 'grants.manage', orgRef(actor), actor.ctx, actor.snapshot).allow;
  const orgId = orgIdOf(actor);
  const snap = snapshotOf(actor, userId, read);
  const works = (p) => checkFeature(actor.snapshot, PERMISSIONS[p].feature) === null;
  const nodes = new Map([[`org:${orgId}`, { type: 'org', id: orgId, name: actor.snapshot.org.name ?? null }],
    ...read.grants.map((g) => [`${g.resource.type}:${g.resource.id}`, g.resource])]);
  return [...nodes.values()].sort((a, b) => rank(a.type) - rank(b.type) || String(a.name ?? '').localeCompare(String(b.name ?? '')))
    .map((resource) => {
      const path = actor.snapshot.tree.pathOf(inputResourceRef(orgId, resource));
      if (!path) return { from: [] }; // added since the actor's snapshot was read
      const from = userSources(userId, path, snap)
        .map((s) => sourceView(s, { member: read.member, placeType: resource.type, works, now: actor.ctx.now, seesNetworks }))
        .filter((s) => s.permissions.length > 0);
      const now = new Set(from.filter((s) => s.state === 'working').flatMap((s) => s.permissions));
      return Object.freeze({ resource, permissions: Object.keys(PERMISSIONS).filter((p) => now.has(p)), from });
    }).filter((p) => p.from.length > 0);
}

/** @param {import('./actor.js').Deps} deps */
export function createEffectiveAccess(deps) {
  checkDeps(deps);
  return Object.freeze({
    /**
     * @param {import('./actor.js').Actor} actor @param {string} userId a member of the actor's org
     * @returns {Promise<{ member: object, role: object, groups: object[], places: object[], orgNetworks: boolean,
     *   otherOrgShares: boolean }>}  orgNetworks: the org lets people in from its own networks only;
     *   otherOrgShares: something here is shared with another org, which this list does not follow
     */
    async show(actor, givenUserId) {
      const userId = parseInput(uuid, givenUserId);
      authorizeAny(actor, VIEWERS);
      const orgId = orgIdOf(actor);
      return runInOrg(deps, actor, { write: false }, async (q) => {
        const read = await readAll(q, orgId, userId);
        const { member } = read;
        return Object.freeze({
          member: { id: userId, name: member.display_name, email: member.email, status: member.status },
          role: { id: member.role_id, name: member.role_name }, groups: member.groups,
          places: placesOf(actor, userId, read),
          orgNetworks: Array.isArray(actor.snapshot.org.security?.ipAllowlist), otherOrgShares: read.hasOrgShares,
        });
      });
    },
  });
}
