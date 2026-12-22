// The first Owner of an org made from the platform console: an invitation with the built-in Owner role.
//
// STUB until the identity lane's invitations service (src/identity/invitations.js) exists: the platform orgs
// service takes that service as deps.invitations.inviteOwner and uses this only when it is missing. The row
// and token follow the same rules (spec §10.4): 32 random bytes, base64url, in the link's fragment; the
// database keeps sha256(token); valid for 7 days. Accepting it is the invitations service's job.
//
// There is no email provider yet, so the link is always returned for the staff member to hand over; when an
// outbox is wired in (deps.notify) the `invitation` email is queued in the same transaction too.

import { createHash, randomBytes } from 'node:crypto';
import { tokenLink } from '../identity/email/links.js';
import { notify } from './common.js';

export const INVITATION_DAYS = 7;
const DAY_MS = 24 * 3600e3;

/**
 * @param {import('../db/tx.js').Queryable} q  the creating (nvr_system) transaction
 * @param {{ deps: { publicUrl?: string, notify?: import('./common.js').Notify },
 *   actor: import('./common.js').StaffActor, org: import('./common.js').OrgRow, email: string }} input
 * @returns {Promise<Readonly<{ id: string, email: string, link: string|null, expiresAt: string }>>}
 *   link: null only when no public URL is configured (the composition root always passes one).
 */
export async function createOwnerInvitation(q, { deps, actor, org, email }) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(actor.ctx.now + INVITATION_DAYS * DAY_MS).toISOString();
  const { rows } = await q.query(`insert into app.invitations (org_id, email, role_id, token_hash, invited_by, expires_at)
      select $1, $2, r.id, $3, $4, $5::timestamptz from app.roles r where r.org_id is null and r.key = 'owner'
    returning id`, [org.id, email, createHash('sha256').update(token, 'utf8').digest(), actor.principal.userId, expiresAt]);
  if (!rows[0]) throw new Error('the built-in Owner role is missing; run the catalogue sync');
  const link = deps.publicUrl ? tokenLink(deps.publicUrl, 'invite', token) : null;
  if (link) {
    const inviter = (await q.query('select display_name from app.users where id = $1', [actor.principal.userId])).rows[0];
    await notify(deps, q, { to: email, template: 'invitation', params: { link, orgName: org.name,
      inviterName: inviter?.display_name ?? 'Platform support', days: INVITATION_DAYS } });
  }
  return Object.freeze({ id: rows[0].id, email, link, expiresAt });
}
