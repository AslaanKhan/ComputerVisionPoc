// An admin's reset link for a member (spec §12.9): while there is no mail provider, the admin hands the
// link over by hand. members.manage, and the member's role must be within the admin's own rights (an
// Admin cannot reset an Owner, §7.3). The link itself is made by recovery.issueResetLink, limited to
// people who belong to this org only (MEMBER_ELSEWHERE otherwise). Audited in the org, without the link.
import { authorize, checkDeps, notFound, orgIdOf, runInOrg, userIdOf } from '../tenancy/actor.js';
import { assertCanGive, readRole } from '../tenancy/delegation.js';
import { TenancyError, parseInput } from '../tenancy/errors.js';
import { uuid } from '../tenancy/validate.js';
import { RecoveryError } from './recovery.js';

const RECOVERY_STATUS = Object.freeze({ NOT_FOUND: 404, MEMBER_ELSEWHERE: 403 });

/**
 * @param {{ db: import('../db/tx.js').Db,
 *   recovery: { issueResetLink: (input: { actorUserId: string, userId: string, ip?: string, onlyOrgId?: string }) => Promise<{ link: string, expiresAt: number }> },
 *   audit?: import('../tenancy/actor.js').Audit }} deps
 */
export function createMemberResetLinks(deps) {
  checkDeps(deps);
  const { recovery, audit } = deps;
  if (typeof recovery?.issueResetLink !== 'function') throw new TypeError('member reset links need the recovery service');

  /** The member's role must be one the actor could give. */
  const assertOutranks = (actor, userId) => runInOrg(deps, actor, { write: false }, async (q) => {
    const orgId = orgIdOf(actor);
    const { rows: [m] } = await q.query('select role_id from app.memberships where org_id = $1 and user_id = $2', [orgId, userId]);
    if (!m) throw notFound();
    const role = await readRole(q, orgId, m.role_id);
    if (role) assertCanGive(actor, role.permissions);
  });

  /**
   * @param {import('../tenancy/actor.js').Actor} actor @param {string} userId
   * @returns {Promise<{ link: string, expiresAt: number }>}
   */
  async function issue(actor, givenUserId) {
    const userId = parseInput(uuid, givenUserId);
    authorize(actor, 'members.manage');
    const actorUserId = userIdOf(actor);
    if (!actorUserId) throw new TenancyError('PERMISSION_DENIED');
    await assertOutranks(actor, userId);
    const orgId = orgIdOf(actor);
    let out;
    try {
      out = await recovery.issueResetLink({ actorUserId, userId, ip: actor.ctx.ip, onlyOrgId: orgId });
    } catch (err) {
      if (!(err instanceof RecoveryError) || !RECOVERY_STATUS[err.code]) throw err;
      throw new TenancyError(err.code, { status: RECOVERY_STATUS[err.code], message: err.message });
    }
    await audit?.write({ orgId, action: 'member.reset_link', resourceType: 'user', resourceId: userId,
      principal: actor.principal, actorUserId, ip: actor.ctx.ip ?? null, requestId: actor.ctx.requestId ?? null,
      details: { expiresAt: new Date(out.expiresAt).toISOString() } });
    return Object.freeze({ link: out.link, expiresAt: out.expiresAt });
  }

  return Object.freeze({ issue });
}
