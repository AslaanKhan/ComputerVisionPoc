// Sharing by email (spec §12.9 POST /api/orgs/:org/share-email): {email, resource, roleId, …the grant's
// conditions}.
//   - The address has an account: a grant to it, through the grants service (grants.manage; grants.crossOrg
//     when they are not a member; the role within the sharer's own rights) -> {grant}.
//   - No account yet: the grant waits in app.share_invitations (migration 0019) and the answer is
//     {invitation: {id, email, link, expiresAt}}: the link is shown to the sharer (there is no mail provider
//     yet). The same checks are made now, so a sharer cannot leave a link for something they could not give.
//     The link opens the invitation page (#/invite); accepting (invitations.js, through the hooks below) makes
//     the account without any membership, then gives the grant as the sharer, with the sharer's rights at
//     that moment: if they have lost them since, nothing is given.
// Each share is its own link (several shares to one address are all kept). 50 a day per org.
import { z } from 'zod';
import { audited, authorize, checkDeps, notFound, orgIdOf, runInOrg, userIdOf } from '../tenancy/actor.js';
import { assertCanGive, readRole } from '../tenancy/delegation.js';
import { TenancyError, fromDeny, parseInput } from '../tenancy/errors.js';
import { createGrantSchema, inputResourceRef, validWindow } from '../tenancy/grant-shape.js';
import { checkFeature } from '../policy/can.js';
import { readSnapshot } from '../policy/snapshot.js';
import { tokenLink } from './email/links.js';
import { assertAccountOn } from './invitation-access.js';
import { INVITE_DAYS, hashOf, invitationError, newToken } from './invitation-rows.js';

const DAY = 86_400_000;
export const SHARE_INVITES_PER_DAY = 50;
const FIELD_FEATURES = Object.freeze({ schedule: 'sharing.schedules', ipAllow: 'sharing.ipAllowlist' });

const shareSchema = createGrantSchema.omit({ subject: true })
  .extend({ email: z.string().trim().toLowerCase().pipe(z.email().max(254)) });

const invalid = (path, message) => new TenancyError('VALIDATION', { message, details: { issues: [{ path, message }] } });

/** The checks grants.create makes, for a grant that is given later to someone outside the org. */
async function assertGivable(actor, q, spec) {
  authorize(actor, 'grants.manage');
  authorize(actor, 'grants.crossOrg'); // no account yet: certainly not a member
  if (!validWindow(spec.validFrom, spec.validUntil)) throw invalid('validUntil', 'The grant must end after it starts.');
  for (const [field, feature] of Object.entries(FIELD_FEATURES)) {
    const denied = spec[field] === undefined || spec[field] === null ? null : checkFeature(actor.snapshot, feature);
    if (denied) throw fromDeny(denied);
  }
  const orgId = orgIdOf(actor);
  if (spec.resource.type === 'org' && spec.resource.id !== orgId) throw notFound();
  const ref = inputResourceRef(orgId, spec.resource);
  if (!actor.snapshot.tree?.pathOf(ref)) throw notFound();
  const role = await readRole(q, orgId, spec.roleId);
  if (!role) throw invalid('roleId', 'That role does not exist here.');
  assertCanGive(actor, role.permissions, ref);
}

/**
 * A live share invitation by token hash, with what the invitation page shows. In the caller's q (the
 * invitations' db.system('auth') transaction).
 * @returns {Promise<Record<string, any>|null>}
 */
export async function findLiveShare(q, tokenHash, { lock = false } = {}) {
  const { rows: [row] } = await q.query(`select i.id, i.org_id, i.email::text as email, i.grant_spec, i.invited_by,
      i.expires_at, o.name as org_name, r.id as role_id, r.name as role_name,
      (select u.display_name from app.users u where u.id = i.invited_by) as inviter_name,
      (select u.id from app.users u where u.email = i.email and u.status <> 'deleted') as account_id
    from app.share_invitations i join app.orgs o on o.id = i.org_id
      left join app.roles r on r.id::text = i.grant_spec->>'roleId'
    where i.token_hash = $1 and i.accepted_at is null and i.revoked_at is null and i.expires_at > now()
      and o.status = 'active' ${lock ? 'for update of i' : ''}`, [tokenHash]);
  return row ? { ...row, kind: 'share', require_mfa: false } : null;
}

/** Spends a share invitation for userId (no membership: they are given a grant, not a place in the org). */
export async function spendShare(q, inv, userId) {
  await q.query('update app.share_invitations set accepted_at = now(), accepted_by = $2 where id = $1', [inv.id, userId]);
}

/**
 * @param {{ db: import('../db/tx.js').Db, sys: import('../db/tx.js').SystemDb,   // systemFor('src/identity/share-email.js')
 *   grants: { create: (actor: object, input: object) => Promise<object> }, throttle: { hit: Function },
 *   publicUrl: string, audit?: import('../tenancy/actor.js').Audit, log?: { warn?: (m: string) => void },
 *   perDay?: number, now?: () => number }} deps
 */
export function createShareEmail(deps) {
  checkDeps(deps);
  const { sys, grants, throttle, publicUrl, log, perDay = SHARE_INVITES_PER_DAY, now = Date.now } = deps;
  if (!sys || typeof sys.system !== 'function') throw new TypeError('share-email needs the system capability');
  tokenLink(publicUrl, 'invite', 'x'.repeat(43)); // checks the public URL at start

  const accountOf = (email) => sys.system('auth', (q) => q.query(
    "select id from app.users where email = $1::citext and status = 'active'", [email]).then((r) => r.rows[0]?.id ?? null));

  async function invite(actor, email, spec) {
    const orgId = orgIdOf(actor);
    const r = await throttle.hit({ key: `share-invite:${orgId}`, limit: perDay, windowMs: DAY });
    if (!r.allowed) throw invitationError('RATE_LIMITED', { retryAfter: r.retryAfter ?? 1 });
    const token = newToken();
    const row = await runInOrg(deps, actor, { write: true }, async (q) => {
      await assertGivable(actor, q, spec);
      const { rows: [made] } = await q.query(`insert into app.share_invitations
          (org_id, email, grant_spec, token_hash, invited_by, expires_at)
        values ($1, $2, $3::jsonb, $4, $5, now() + make_interval(days => $6)) returning id, expires_at`,
      [orgId, email, JSON.stringify(spec), hashOf(token), userIdOf(actor), INVITE_DAYS]);
      await audited(deps, actor, q, { action: 'share_invitation.create', resourceType: 'share_invitation', resourceId: made.id,
        details: { email, resource: spec.resource, roleId: spec.roleId } });
      return made;
    });
    return Object.freeze({ invitation: Object.freeze({ id: row.id, email, link: tokenLink(publicUrl, 'invite', token),
      expiresAt: new Date(row.expires_at).toISOString() }) });
  }

  /** @returns {Promise<{ grant: object } | { invitation: { id: string, email: string, link: string, expiresAt: string } }>} */
  async function share(actor, input) {
    const { email, ...spec } = parseInput(shareSchema, input);
    authorize(actor, 'grants.manage');
    if (!userIdOf(actor)) throw new TenancyError('PERMISSION_DENIED');
    const account = await accountOf(email);
    if (account) return Object.freeze({ grant: await grants.create(actor, { ...spec, subject: { type: 'user', id: account } }) });
    return invite(actor, email, spec);
  }

  /**
   * After an accepted share invitation committed: the grant, given as the sharer with their rights now.
   * Null (and a warning) when the sharer can no longer give it.
   */
  async function give(inv, userId) {
    const at = now();
    try {
      const { snapshot } = await sys.system('auth', async (q) => {
        await assertAccountOn(q, inv.invited_by);
        return readSnapshot(q, { orgId: inv.org_id, userId: inv.invited_by, now: at });
      });
      const sharer = { principal: { kind: 'user', userId: inv.invited_by, authAt: at, amr: ['pwd'] }, snapshot,
        ctx: { now: at, requestId: `share-invitation:${inv.id}` } };
      return await grants.create(sharer, { ...inv.grant_spec, subject: { type: 'user', id: userId } });
    } catch (err) {
      if (!(err instanceof TenancyError)) throw err;
      log?.warn?.(`share invitation ${inv.id}: the grant was not given (${err.code})`);
      return null;
    }
  }

  return Object.freeze({ share, give, findLive: findLiveShare, spend: spendShare });
}
