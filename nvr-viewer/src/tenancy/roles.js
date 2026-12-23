// Roles (spec §12.3, §7.3): everyone with members.read sees the built-ins and the org's custom roles.
// Custom roles are made, changed and deleted with roles.manage; their permissions must be in the org's plan
// and held by the caller (when changing a role, only the added ones are checked). Built-ins never change.
// A role still given to someone (a member, an active grant, a pending invitation) is not deleted.

import { z } from 'zod';
import { plainName } from '../identity/names.js';
import { ORG_PERMISSION_KEYS } from '../policy/permissions.js';
import { LIST_PEOPLE_PERMS, audited, authorize, authorizeAny, checkDeps, notFound, orgIdOf, runInOrg } from './actor.js';
import { UPDATED_AT_SQL, assertCanGive, assertEntitled, readRole, toRoleView } from './delegation.js';
import { TenancyError, parseInput } from './errors.js';
import { uuid } from './validate.js';

const ORG_PERMS = new Set(ORG_PERMISSION_KEYS);
/** A list of org permissions, without repeats, in order. */
export const permissionList = z.array(z.string().refine((p) => ORG_PERMS.has(p), { message: 'Not an org permission.' }))
  .max(ORG_PERMISSION_KEYS.length).transform((list) => [...new Set(list)].sort());
const name = plainName(60);
const description = z.string().trim().max(300);

const createSchema = z.strictObject({ name, description: description.optional(), permissions: permissionList });
const patchSchema = z.strictObject({
  name: name.optional(), description: description.optional(), permissions: permissionList.optional(),
}).refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to change.' });
const optionsSchema = z.strictObject({ ifMatch: z.string().optional() });

/** The database's unique constraint on role names, as the error it means. */
export const ROLE_UNIQUE = Object.freeze({ roles_org_id_name_key: 'NAME_TAKEN' });

async function insertPermissions(q, orgId, roleId, perms) {
  if (perms.length === 0) return;
  await q.query(`insert into app.role_permissions (role_id, org_id, permission)
    select $1, $2, p from unnest($3::text[]) as p`, [roleId, orgId, perms]);
}

/** A custom role of this org, locked; BUILTIN_ROLE for a built-in, NOT_FOUND for anything else. */
async function lockCustomRole(q, orgId, roleId) {
  const role = await readRole(q, orgId, roleId);
  if (!role) throw notFound();
  if (role.builtin) throw new TenancyError('BUILTIN_ROLE');
  const { rows } = await q.query(`select ${UPDATED_AT_SQL} as updated_at from app.roles r
    where r.id = $1 and r.org_id = $2 for update`, [roleId, orgId]);
  if (!rows[0]) throw notFound();
  return { ...role, updatedAt: rows[0].updated_at };
}

async function usage(q, orgId, roleId) {
  const { rows } = await q.query(`select
      (select count(*)::int from app.memberships where org_id = $1 and role_id = $2) as members,
      (select count(*)::int from app.grants where org_id = $1 and role_id = $2 and revoked_at is null) as grants,
      (select count(*)::int from app.invitations where org_id = $1
         and (role_id = $2 or access @> jsonb_build_array(jsonb_build_object('roleId', $2::uuid::text)))
         and accepted_at is null and revoked_at is null and expires_at > now()) as invitations`, [orgId, roleId]);
  return rows[0];
}

/** Makes a custom role in the caller's transaction, with every check. @returns {Promise<import('./delegation.js').RoleView>} */
export async function createRoleIn(deps, actor, q, body) {
  authorize(actor, 'roles.manage');
  assertEntitled(actor, body.permissions);
  assertCanGive(actor, body.permissions);
  const orgId = orgIdOf(actor);
  const { rows } = await q.query(`insert into app.roles as r (org_id, name, description, scope)
    values ($1, $2, $3, 'org')
    returning r.id, r.org_id, r.key, r.name, r.description, r.is_builtin, ${UPDATED_AT_SQL} as updated_at`,
  [orgId, body.name, body.description ?? '']);
  await insertPermissions(q, orgId, rows[0].id, body.permissions);
  await audited(deps, actor, q, { action: 'role.create', resourceType: 'role', resourceId: rows[0].id,
    details: { name: body.name, permissions: body.permissions } });
  return toRoleView(rows[0], body.permissions);
}

async function patchRole(deps, actor, roleId, body, { ifMatch }) {
  const orgId = orgIdOf(actor);
  return runInOrg(deps, actor, { write: true, unique: ROLE_UNIQUE }, async (q) => {
    const role = await lockCustomRole(q, orgId, roleId);
    if (ifMatch !== undefined && ifMatch !== role.updatedAt) throw new TenancyError('STALE');
    const next = body.permissions ?? role.permissions;
    const added = next.filter((p) => !role.permissions.includes(p));
    const removed = role.permissions.filter((p) => !next.includes(p));
    assertEntitled(actor, added);
    assertCanGive(actor, added);
    assertCanGive(actor, removed); // weakening a role above your own rights is refused too
    const { rows } = await q.query(`update app.roles r set name = coalesce($3, name),
        description = coalesce($4, description),
        updated_at = greatest(clock_timestamp(), updated_at + interval '1 microsecond')
      where r.id = $1 and r.org_id = $2
      returning r.id, r.org_id, r.key, r.name, r.description, r.is_builtin, ${UPDATED_AT_SQL} as updated_at`,
    [roleId, orgId, body.name ?? null, body.description ?? null]);
    if (removed.length > 0) {
      await q.query('delete from app.role_permissions where role_id = $1 and permission = any($2::text[])',
        [roleId, removed]);
    }
    await insertPermissions(q, orgId, roleId, added);
    await audited(deps, actor, q, { action: 'role.update', resourceType: 'role', resourceId: roleId,
      details: { added, removed, renamed: body.name !== undefined } });
    return toRoleView(rows[0], next);
  });
}

/** @param {import('./actor.js').Deps} deps */
export function createRolesService(deps) {
  checkDeps(deps);
  return Object.freeze({
    /** @returns {Promise<import('./delegation.js').RoleView[]>} */
    async list(actor) {
      authorizeAny(actor, LIST_PEOPLE_PERMS);
      return runInOrg(deps, actor, { write: false }, async (q) => {
        const { rows } = await q.query(`select r.id, r.org_id, r.key, r.name, r.description, r.is_builtin,
            ${UPDATED_AT_SQL} as updated_at,
            coalesce((select array_agg(p.permission order by p.permission) from app.role_permissions p
                       where p.role_id = r.id), '{}') as permissions
          from app.roles r where r.scope = 'org' and (r.org_id is null or r.org_id = $1)
          order by r.is_builtin desc, lower(r.name)`, [orgIdOf(actor)]);
        return Object.freeze(rows.map((r) => toRoleView(r, r.permissions)));
      });
    },

    /** @returns {Promise<import('./delegation.js').RoleView>} */
    async create(actor, input) {
      const body = parseInput(createSchema, input);
      authorize(actor, 'roles.manage');
      return runInOrg(deps, actor, { write: true, unique: ROLE_UNIQUE }, (q) => createRoleIn(deps, actor, q, body));
    },

    /**
     * @param {{ ifMatch?: string }} [options]  ifMatch: the updatedAt the caller last saw (else STALE)
     * @returns {Promise<import('./delegation.js').RoleView>}
     */
    async patch(actor, givenRoleId, input, options = {}) {
      const roleId = parseInput(uuid, givenRoleId);
      const body = parseInput(patchSchema, input);
      const opts = parseInput(optionsSchema, options);
      authorize(actor, 'roles.manage');
      return patchRole(deps, actor, roleId, body, opts);
    },

    /** Deletes a custom role nobody uses; revoked grants and finished invitations with it go too. */
    async remove(actor, givenRoleId) {
      const roleId = parseInput(uuid, givenRoleId);
      authorize(actor, 'roles.manage');
      const orgId = orgIdOf(actor);
      await runInOrg(deps, actor, { write: true }, async (q) => {
        const role = await lockCustomRole(q, orgId, roleId);
        const used = await usage(q, orgId, roleId);
        if (used.members + used.grants + used.invitations > 0) {
          throw new TenancyError('ROLE_IN_USE', { details: used });
        }
        await q.query('delete from app.grants where org_id = $1 and role_id = $2', [orgId, roleId]);
        await q.query('delete from app.invitations where org_id = $1 and role_id = $2', [orgId, roleId]);
        await q.query('delete from app.roles where id = $1 and org_id = $2', [roleId, orgId]);
        await audited(deps, actor, q, { action: 'role.delete', resourceType: 'role', resourceId: roleId,
          details: { name: role.name } });
      });
    },
  });
}
