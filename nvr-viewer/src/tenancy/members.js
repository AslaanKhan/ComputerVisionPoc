// Members of an org (spec §12.2, §7.3): list with members.read; change a role or status, or remove, with
// members.manage and never beyond the caller's own rights (neither the member's current role nor the new
// one); anyone may leave. The last active Owner stays: checked here for a clear answer, and by the
// database at commit (memberships_last_owner) so two Owners stepping down at once cannot both succeed.

import { z } from 'zod';
import { LIST_PEOPLE_PERMS, audited, authorize, authorizeAny, checkDeps, notFound, orgIdOf, runInOrg, userIdOf } from './actor.js';
import { assertCanGive, readRole } from './delegation.js';
import { checkLimit } from './limits.js';
import { TenancyError, invalid, parseInput } from './errors.js';
import { uuid } from './validate.js';

const patchSchema = z.strictObject({
  roleId: uuid.optional(),
  status: z.enum(['active', 'suspended']).optional(),
}).refine((v) => v.roleId !== undefined || v.status !== undefined, { message: 'Nothing to change.' });

const MEMBER_SQL = `select m.user_id, u.display_name, u.email::text as email, m.role_id, r.key as role_key,
    r.name as role_name, m.status, m.joined_at,
    coalesce((select json_agg(json_build_object('id', g.id, 'name', g.name) order by lower(g.name), g.id)
               from app.group_members gm join app.groups g on g.id = gm.group_id
               where gm.org_id = m.org_id and gm.user_id = m.user_id), '[]') as groups
  from app.memberships m join app.users u on u.id = m.user_id join app.roles r on r.id = m.role_id
  where m.org_id = $1`;

/**
 * @typedef {{ user: { id: string, name: string, email: string }, role: { id: string, key: string|null,
 *   name: string }, groups: { id: string, name: string }[], status: string, joinedAt: Date }} MemberView
 *   mfa is not included: nvr_app cannot read the credential tables (src/identity owns them).
 */

/** @returns {MemberView} */
function toView(row) {
  return Object.freeze({
    user: Object.freeze({ id: row.user_id, name: row.display_name, email: row.email }),
    role: Object.freeze({ id: row.role_id, key: row.role_key ?? null, name: row.role_name }),
    groups: Object.freeze((typeof row.groups === 'string' ? JSON.parse(row.groups) : row.groups).map((g) => Object.freeze(g))),
    status: row.status, joinedAt: row.joined_at,
  });
}

async function readMember(q, orgId, userId) {
  const { rows } = await q.query(`${MEMBER_SQL} and m.user_id = $2`, [orgId, userId]);
  return rows[0] ?? null;
}

/** Locks the member's row; NOT_FOUND unless they are a member here. */
async function lockMember(q, orgId, userId) {
  const { rows } = await q.query(`select m.role_id, m.status, (r.key = 'owner' and r.org_id is null) as is_owner
    from app.memberships m join app.roles r on r.id = m.role_id
    where m.org_id = $1 and m.user_id = $2 for update of m`, [orgId, userId]);
  if (!rows[0]) throw notFound();
  return rows[0];
}

/** Refuses a change that would leave no active Owner (the database checks again at commit). */
async function keepAnOwner(q, orgId, userId) {
  const { rows } = await q.query(`select count(*)::int as n from app.memberships m join app.roles r on r.id = m.role_id
    where m.org_id = $1 and m.user_id <> $2 and m.status = 'active' and r.key = 'owner' and r.org_id is null`,
  [orgId, userId]);
  if (rows[0].n === 0) throw new TenancyError('LAST_OWNER');
}

/** The member's current role must be within the caller's rights (an Admin cannot change an Owner). */
async function assertOutranks(actor, q, orgId, current) {
  const role = await readRole(q, orgId, current.role_id);
  if (role) assertCanGive(actor, role.permissions);
}

/** A suspended member set back to active counts against limit.members (the org row is locked first). */
async function countIfReactivated(actor, q, orgId, userId) {
  const { rows } = await q.query('select status from app.memberships where org_id = $1 and user_id = $2',
    [orgId, userId]);
  if (rows[0]?.status !== 'suspended') return;
  await checkLimit(q, { orgId, key: 'limit.members', entitlements: actor.snapshot.entitlements });
}

/** Changes a member's role or status in the caller's transaction, with every check but members.manage itself. */
export async function changeMemberIn(deps, actor, q, userId, body) {
  const orgId = orgIdOf(actor);
  if (body.status === 'active') await countIfReactivated(actor, q, orgId, userId);
  const current = await lockMember(q, orgId, userId);
  await assertOutranks(actor, q, orgId, current);
  const role = body.roleId ? await readRole(q, orgId, body.roleId) : null;
  if (body.roleId && !role) throw invalid('roleId', 'That role does not exist here.');
  if (role) assertCanGive(actor, role.permissions);
  const losesOwner = current.is_owner && current.status === 'active'
    && ((role && role.key !== 'owner') || body.status === 'suspended');
  if (losesOwner) await keepAnOwner(q, orgId, userId);
  await q.query(`update app.memberships set role_id = coalesce($3, role_id), status = coalesce($4, status)
    where org_id = $1 and user_id = $2`, [orgId, userId, body.roleId ?? null, body.status ?? null]);
  await audited(deps, actor, q, { action: 'member.update', resourceType: 'user', resourceId: userId,
    details: { roleId: body.roleId ?? null, status: body.status ?? null, previousRoleId: current.role_id } });
  return toView(await readMember(q, orgId, userId));
}

/**
 * @param {import('./actor.js').Deps & { afterRemoval?: (userId: string) => Promise<void> }} deps
 *   afterRemoval: closes their account when this was the last thing it belonged to (identity/close-account.js)
 */
export function createMembersService(deps) {
  checkDeps(deps);
  return Object.freeze({
    /** @returns {Promise<MemberView[]>} */
    async list(actor) {
      authorizeAny(actor, LIST_PEOPLE_PERMS);
      return runInOrg(deps, actor, { write: false }, async (q) => {
        const { rows } = await q.query(`${MEMBER_SQL} order by lower(u.display_name), m.user_id`, [orgIdOf(actor)]);
        return Object.freeze(rows.map(toView));
      });
    },

    /** @returns {Promise<MemberView>} */
    async patch(actor, givenUserId, input) {
      const body = parseInput(patchSchema, input);
      const userId = parseInput(uuid, givenUserId);
      authorize(actor, 'members.manage');
      return runInOrg(deps, actor, { write: true }, (q) => changeMemberIn(deps, actor, q, userId, body));
    },

    /** Removes a member; leaving needs no permission. @returns {Promise<void>} */
    async remove(actor, givenUserId) {
      const userId = parseInput(uuid, givenUserId);
      const self = userId === userIdOf(actor);
      if (!self) authorize(actor, 'members.manage');
      const orgId = orgIdOf(actor);
      await runInOrg(deps, actor, { write: true }, async (q) => {
        const current = await lockMember(q, orgId, userId);
        if (!self) await assertOutranks(actor, q, orgId, current);
        if (current.is_owner && current.status === 'active') await keepAnOwner(q, orgId, userId);
        await q.query('delete from app.memberships where org_id = $1 and user_id = $2', [orgId, userId]);
        // Their direct grants here go too: left alone they would turn into cross-org grants.
        await q.query(`update app.grants set revoked_at = now(), revoked_by = $3
          where org_id = $1 and subject_user_id = $2 and revoked_at is null`, [orgId, userId, userIdOf(actor)]);
        // So do the API keys they made here: a key's scopes were checked against its creator's rights (§7.3).
        const keys = await q.query(`update app.api_keys set revoked_at = now()
          where org_id = $1 and created_by = $2 and revoked_at is null`, [orgId, userId]);
        await audited(deps, actor, q, { action: self ? 'member.leave' : 'member.remove', resourceType: 'user',
          resourceId: userId, details: { roleId: current.role_id, apiKeysRevoked: keys.rowCount ?? 0 } });
      });
      await deps.afterRemoval?.(userId);
    },
  });
}
