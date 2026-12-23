// The places an invitation gives (Invite and give access; migration 0034). They wait on the invitation and
// become grants when the person joins, in the same transaction as the membership: all of them, or the
// invitation is not accepted at all. Every place is checked twice with the checks a grant gets now
// (tenancy/grants.js assertGivable): when the invitation is made, with the inviter's rights, and when it is
// accepted, with the rights the inviter has THEN. If the inviter has lost them, or a place is gone or has
// moved to another org, nothing is given and nobody joins.
import { readSnapshot } from '../policy/snapshot.js';
import { authorize, userIdOf } from '../tenancy/actor.js';
import { TenancyError, invalid } from '../tenancy/errors.js';
import { assertGivable, createGrantIn } from '../tenancy/grants.js';
import { placesOnlyRoleId, withRoles } from '../tenancy/access-roles.js';
import { assertGroups, giveableRole } from './invitation-rows.js';

const NOT_THEIRS = 'You are here through support access, and an invitation with chosen places must come from someone who stays: an Owner or Admin of this organisation.';

/** Everything the inviter gives: the org role, the groups and each place. */
async function assertMayInvite(actor, q, { orgId, roleId, groupIds, access }) {
  authorize(actor, 'members.manage');
  await giveableRole(actor, q, orgId, roleId);
  await assertGroups(actor, q, orgId, groupIds);
  if (access.length > 0) authorize(actor, 'grants.manage');
  for (const place of access) await assertGivable(actor, q, place);
}

/**
 * Someone here through a support session holds nothing once it ends, so their invitation could never be
 * accepted: refused now, unless their own membership is enough.
 */
async function assertStays(actor, q, given) {
  if (!actor.principal.support) return;
  const { userId, authAt, amr } = actor.principal;
  try {
    await assertMayInvite({ ...actor, principal: { kind: 'user', userId, authAt, amr } }, q, given);
  } catch (err) {
    if (err instanceof TenancyError) throw new TenancyError('PERMISSION_DENIED', { message: NOT_THEIRS });
    throw err;
  }
}

/**
 * What a new invitation gives, checked: a role for every place, and the org role (without one, the built-in
 * role that gives nothing by itself).
 * @returns {Promise<{ roleId: string, access: object[] }>}
 */
export async function prepareAccess(deps, actor, q, { orgId, roleId, groupIds, access }) {
  if (!roleId && access.length === 0 && groupIds.length === 0) throw invalid('access', 'Choose at least one place.');
  if (access.length > 0) authorize(actor, 'grants.manage'); // before a role is made for one of them
  const given = { orgId, groupIds, roleId: roleId ?? await placesOnlyRoleId(q), access: await withRoles(deps, actor, q, access) };
  await assertMayInvite(actor, q, given);
  await assertStays(actor, q, given);
  return { roleId: given.roleId, access: given.access };
}

/** May the actor send this invitation again as their own? Every place must still be there and theirs to give. */
export async function assertMayResend(actor, q, orgId, row) {
  const given = { orgId, roleId: row.role_id, groupIds: await stillHere(q, orgId, row.group_ids), access: row.access };
  try {
    await assertMayInvite(actor, q, given);
  } catch (err) {
    if (err?.code === 'NOT_FOUND') {
      throw new TenancyError('ACCESS_CHANGED', { status: 409, message: 'A place in this invitation is no longer in this organisation. Cancel it and invite them again.' });
    }
    throw err;
  }
  await assertStays(actor, q, given);
}

const stillHere = async (q, orgId, ids) => (await q.query(
  'select id from app.groups where org_id = $1 and id = any($2::uuid[])', [orgId, ids])).rows.map((r) => r.id);

/** Someone whose account is turned off gives nothing any more, whatever their role still says. */
export async function assertAccountOn(q, userId) {
  const { rows } = await q.query("select 1 from app.users where id = $1 and status = 'active'", [userId]);
  if (!rows[0]) throw new TenancyError('PERMISSION_DENIED');
}

/**
 * The inviter as they are now, for judging what they may give. The org's network list is left out: it says
 * where a person may connect from, and the inviter is not connecting.
 */
async function inviterNow(q, inv, now) {
  await assertAccountOn(q, inv.invited_by);
  const { snapshot } = await readSnapshot(q, { orgId: inv.org_id, userId: inv.invited_by, now });
  const org = Object.freeze({ ...snapshot.org, security: { ...snapshot.org.security, ipAllowlist: null } });
  return { principal: { kind: 'user', userId: inv.invited_by, authAt: now, amr: ['pwd'] },
    snapshot: Object.freeze({ ...snapshot, org }), ctx: { now, requestId: `invitation:${inv.id}` } };
}

/**
 * The accepted invitation's places, given as the inviter in the accepting transaction, after the person has
 * joined. Throws ACCESS_CHANGED (the transaction then rolls back: nobody joined, the link still works).
 * @param {{ audit?: object }} deps @param {import('../db/tx.js').Queryable} q  a system transaction
 * @param {Record<string, any>} inv  a live invitation (findLive); one without `access` is left alone
 */
export async function giveInvitedAccess(deps, q, inv, userId, now) {
  if (!inv.access) return;
  try {
    const actor = await inviterNow(q, inv, now);
    await assertMayInvite(actor, q, { orgId: inv.org_id, roleId: inv.role_id,
      groupIds: await stillHere(q, inv.org_id, inv.group_ids), access: inv.access });
    for (const place of inv.access) {
      await createGrantIn(deps, actor, q, { ...place, subject: { type: 'user', id: userId } }, { details: { invitationId: inv.id } });
    }
  } catch (err) {
    if (!(err instanceof TenancyError)) throw err;
    // The person accepting is told only that; the reason goes to the org's audit log (invitations.js).
    throw Object.assign(new TenancyError('ACCESS_CHANGED', { status: 409,
      message: `The access in this invitation can no longer be given. Ask ${inv.inviter_name ?? 'the person who invited you'} to send a new one.` }),
    { refused: Object.freeze({ orgId: inv.org_id, id: inv.id, reason: err.code }) });
  }
}

/** Takes the new inviter for an invitation sent again (their rights are the ones checked on accepting). */
export async function setInviter(actor, q, id) {
  await q.query('update app.invitations set invited_by = $2 where id = $1', [id, userIdOf(actor)]);
}
