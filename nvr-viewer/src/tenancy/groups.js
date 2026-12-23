// Groups (spec §12.3, T6.2): groups.manage (the members.groups feature). A group's members get its grants,
// so putting someone into a group is giving them those grants: every active grant of the group must be
// within the caller's own rights at its resource (§7.3), as if the caller gave it directly.

import { z } from 'zod';
import { plainName } from '../identity/names.js';
import { audited, authorize, checkDeps, notFound, orgIdOf, runInOrg } from './actor.js';
import { assertCanGive, readRole } from './delegation.js';
import { parseInput } from './errors.js';
import { grantResourceRef } from './grant-shape.js';
import { uuid } from './validate.js';

const MAX_GROUP_MEMBERS = 1000;
const name = plainName(60);
const description = z.string().trim().max(300);
const createSchema = z.strictObject({ name, description: description.optional() });
const patchSchema = z.strictObject({ name: name.optional(), description: description.optional() })
  .refine((v) => v.name !== undefined || v.description !== undefined, { message: 'Nothing to change.' });
const membersSchema = z.strictObject({ userIds: z.array(uuid).max(MAX_GROUP_MEMBERS) });

const UNIQUE = Object.freeze({ groups_org_id_name_key: 'NAME_TAKEN' });
const GROUP_SQL = `select g.id, g.name, g.description,
    (select count(*)::int from app.group_members gm where gm.group_id = g.id) as member_count
  from app.groups g where g.org_id = $1`;

/** @typedef {{ id: string, name: string, description: string, memberCount: number }} GroupView */

/** @returns {GroupView} */
const toView = (row) => Object.freeze({ id: row.id, name: row.name, description: row.description,
  memberCount: row.member_count });

async function readGroup(q, orgId, groupId, { lock = false } = {}) {
  const { rows } = await q.query(`${GROUP_SQL} and g.id = $2 ${lock ? 'for update of g' : ''}`, [orgId, groupId]);
  if (!rows[0]) throw notFound();
  return toView(rows[0]);
}

/** Every active grant of the group must be one the actor could give. */
async function assertMayJoin(actor, q, orgId, groupId) {
  const { rows } = await q.query(`select role_id, resource_type, site_id, recorder_id, camera_id from app.grants
    where org_id = $1 and subject_group_id = $2 and revoked_at is null`, [orgId, groupId]);
  for (const g of rows) {
    const role = await readRole(q, orgId, g.role_id);
    if (role) assertCanGive(actor, role.permissions, grantResourceRef(orgId, g));
  }
}

async function setMembers(deps, actor, groupId, userIds) {
  const orgId = orgIdOf(actor);
  const wanted = [...new Set(userIds)];
  return runInOrg(deps, actor, { write: true }, async (q) => {
    await readGroup(q, orgId, groupId, { lock: true });
    const { rows } = await q.query('select user_id from app.group_members where group_id = $1', [groupId]);
    const current = new Set(rows.map((r) => r.user_id));
    const added = wanted.filter((u) => !current.has(u));
    const removed = [...current].filter((u) => !wanted.includes(u));
    if (added.length > 0) await assertMayJoin(actor, q, orgId, groupId);
    if (removed.length > 0) {
      await q.query('delete from app.group_members where group_id = $1 and user_id = any($2::uuid[])', [groupId, removed]);
    }
    if (added.length > 0) {
      await q.query(`insert into app.group_members (org_id, group_id, user_id)
        select $1, $2, u from unnest($3::uuid[]) as u`, [orgId, groupId, added]);
    }
    await audited(deps, actor, q, { action: 'group.members', resourceType: 'group', resourceId: groupId,
      details: { added, removed } });
    return Object.freeze({ id: groupId, userIds: Object.freeze(wanted) });
  });
}

/** @param {import('./actor.js').Deps} deps */
export function createGroupsService(deps) {
  checkDeps(deps);
  return Object.freeze({
    /** @returns {Promise<GroupView[]>} */
    async list(actor) {
      authorize(actor, 'groups.manage');
      return runInOrg(deps, actor, { write: false }, async (q) => {
        const { rows } = await q.query(`${GROUP_SQL} order by lower(g.name), g.id`, [orgIdOf(actor)]);
        return Object.freeze(rows.map(toView));
      });
    },

    /** @returns {Promise<GroupView>} */
    async create(actor, input) {
      const body = parseInput(createSchema, input);
      authorize(actor, 'groups.manage');
      return runInOrg(deps, actor, { write: true, unique: UNIQUE }, async (q) => {
        const { rows } = await q.query(`insert into app.groups (org_id, name, description) values ($1, $2, $3)
          returning id`, [orgIdOf(actor), body.name, body.description ?? '']);
        await audited(deps, actor, q, { action: 'group.create', resourceType: 'group', resourceId: rows[0].id,
          details: { name: body.name } });
        return readGroup(q, orgIdOf(actor), rows[0].id);
      });
    },

    /** @returns {Promise<GroupView>} */
    async patch(actor, givenGroupId, input) {
      const groupId = parseInput(uuid, givenGroupId);
      const body = parseInput(patchSchema, input);
      authorize(actor, 'groups.manage');
      return runInOrg(deps, actor, { write: true, unique: UNIQUE }, async (q) => {
        const { rows } = await q.query(`update app.groups set name = coalesce($3, name),
          description = coalesce($4, description) where org_id = $1 and id = $2 returning id`,
        [orgIdOf(actor), groupId, body.name ?? null, body.description ?? null]);
        if (!rows[0]) throw notFound();
        await audited(deps, actor, q, { action: 'group.update', resourceType: 'group', resourceId: groupId,
          details: { fields: Object.keys(body) } });
        return readGroup(q, orgIdOf(actor), groupId);
      });
    },

    /** Deletes a group; its memberships and grants go with it. */
    async remove(actor, givenGroupId) {
      const groupId = parseInput(uuid, givenGroupId);
      authorize(actor, 'groups.manage');
      await runInOrg(deps, actor, { write: true }, async (q) => {
        const group = await readGroup(q, orgIdOf(actor), groupId, { lock: true });
        await q.query('delete from app.groups where org_id = $1 and id = $2', [orgIdOf(actor), groupId]);
        await audited(deps, actor, q, { action: 'group.delete', resourceType: 'group', resourceId: groupId,
          details: { name: group.name } });
      });
    },

    /** Sets the group's members (all must be members of the org). */
    async setMembers(actor, givenGroupId, input) {
      const groupId = parseInput(uuid, givenGroupId);
      const body = parseInput(membersSchema, input);
      authorize(actor, 'groups.manage');
      return setMembers(deps, actor, groupId, body.userIds);
    },
  });
}
