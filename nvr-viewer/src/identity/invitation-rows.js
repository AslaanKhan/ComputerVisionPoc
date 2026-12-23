// The SQL and checks behind invitations.js (spec §10.8, §12.9). Nothing here opens a transaction: every
// function takes the caller's q (a tenant transaction for the admin side, db.system('auth') for show and
// accept in invitations.js).
import { createHash, randomBytes } from 'node:crypto';
import { notFound } from '../tenancy/actor.js';
import { assertCanGive, readRole } from '../tenancy/delegation.js';
import { TenancyError } from '../tenancy/errors.js';
import { grantResourceRef } from '../tenancy/grant-shape.js';
import { PLACES_ONLY } from '../policy/roles.js';
import { assertMayTouch, describeAccess } from './invitation-places.js';

/** How long an invitation link works. */
export const INVITE_DAYS = 7;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

const CODES = Object.freeze({
  TOKEN_INVALID: [404, 'This invitation has expired, was already used or was withdrawn.'],
  EMAIL_MISMATCH: [403, 'This invitation is for a different email address. Sign in with the invited address.'],
  ACCOUNT_EXISTS: [409, 'An account with this email already exists. Sign in to accept the invitation.'],
  ALREADY_MEMBER: [409, 'This person is already a member of the organisation.'],
  RATE_LIMITED: [429, 'Too many attempts. Try again later.'],
});

/**
 * An invitation refusal as a TenancyError (the routes map those onto the envelope).
 * @param {keyof typeof CODES} code @param {Record<string, unknown>} [details]
 */
export function invitationError(code, details) {
  const [status, message] = CODES[code];
  return new TenancyError(code, { status, message, details });
}

export const newToken = () => randomBytes(32).toString('base64url');
export const hashOf = (token) => createHash('sha256').update(token, 'utf8').digest();
export const isToken = (token) => typeof token === 'string' && TOKEN.test(token);

const iso = (d) => new Date(d).toISOString();

const VIEW_SQL = `select i.id, i.email::text as email, i.role_id, r.name as role_name, i.access, i.created_at, i.expires_at,
    coalesce((select json_agg(json_build_object('id', g.id, 'name', g.name) order by lower(g.name), g.id)
      from app.groups g where g.org_id = i.org_id and g.id = any(i.group_ids)), '[]'::json) as groups
  from app.invitations i join app.roles r on r.id = i.role_id
  where i.org_id = $1 and i.accepted_at is null and i.revoked_at is null`;

/**
 * @typedef {{ id: string, email: string, role: { id: string, name: string },
 *   groups: { id: string, name: string }[], access?: object[], createdAt: string, expiresAt: string }} InvitationView
 *   access: the places it gives (invitation-places.js describeAccess); left out for one made with a role only
 */

/** @returns {InvitationView} */
const toView = (row, access) => Object.freeze({
  id: row.id, email: row.email, role: Object.freeze({ id: row.role_id, name: row.role_name }),
  groups: Object.freeze(row.groups.map((g) => Object.freeze({ id: g.id, name: g.name }))),
  ...(access ? { access } : {}), createdAt: iso(row.created_at), expiresAt: iso(row.expires_at),
});

async function toViews(q, orgId, rows, all) {
  const access = await describeAccess(q, orgId, rows, all);
  return rows.map((row, i) => toView(row, access[i]));
}

/**
 * The org's pending (not accepted, not withdrawn, not expired) invitations, newest first.
 * @param {boolean} all  may the reader manage shares? Without it, no networks or notes (grant-shape.js limitsFor)
 */
export async function listPending(q, orgId, all) {
  const { rows } = await q.query(`${VIEW_SQL} and i.expires_at > now() order by i.created_at desc, i.id`, [orgId]);
  return Object.freeze(await toViews(q, orgId, rows, all));
}

/** One pending invitation (expired ones too: resend revives them), or NOT_FOUND; all: as in listPending. */
export async function readPending(q, orgId, id, all) {
  const { rows } = await q.query(`${VIEW_SQL} and i.id = $2`, [orgId, id]);
  if (!rows[0]) throw notFound();
  return (await toViews(q, orgId, rows, all))[0];
}

/** The org's name and the inviter's display name, for the email. */
export async function mailNames(q, orgId, userId) {
  const { rows: [row] } = await q.query(`select o.name as org_name,
      (select u.display_name from app.users u where u.id = $2) as inviter_name
    from app.orgs o where o.id = $1`, [orgId, userId]);
  return { orgName: row.org_name, inviterName: row.inviter_name ?? 'Someone' };
}

/** ALREADY_MEMBER when an account with this email is a member of the org (active or suspended). */
export async function assertNotMember(q, orgId, email) {
  const { rows } = await q.query(`select 1 from app.memberships m join app.users u on u.id = m.user_id
    where m.org_id = $1 and u.email = $2::citext`, [orgId, email]);
  if (rows.length > 0) throw invitationError('ALREADY_MEMBER');
}

/** Nobody invites themselves (a support or integrator person who is not a member included). */
export async function assertNotSelf(q, userId, email) {
  const { rows } = await q.query('select 1 from app.users where id = $1 and email = $2::citext', [userId, email]);
  if (rows.length > 0) throw new TenancyError('VALIDATION', { message: 'You cannot invite yourself.' });
}

/** The role, which must be one of this org's and within the actor's rights. */
export async function giveableRole(actor, q, orgId, roleId) {
  const role = await readRole(q, orgId, roleId);
  if (!role) throw new TenancyError('VALIDATION', { message: 'That role does not exist here.' });
  assertCanGive(actor, role.permissions);
  return role;
}

/**
 * Every group must be this org's, and each active grant of each group must be one the actor could
 * give: joining a group gives its grants (as groups.js checks for setMembers).
 */
export async function assertGroups(actor, q, orgId, groupIds) {
  if (groupIds.length === 0) return;
  const { rows } = await q.query('select id from app.groups where org_id = $1 and id = any($2::uuid[])', [orgId, groupIds]);
  if (rows.length !== groupIds.length) throw new TenancyError('VALIDATION', { message: 'A group does not exist here.' });
  const grants = await q.query(`select role_id, resource_type, site_id, recorder_id, camera_id from app.grants
    where org_id = $1 and subject_group_id = any($2::uuid[]) and revoked_at is null`, [orgId, groupIds]);
  for (const g of grants.rows) {
    const role = await readRole(q, orgId, g.role_id);
    if (role) assertCanGive(actor, role.permissions, grantResourceRef(orgId, g));
  }
}

/**
 * Locks a pending invitation and checks the actor outranks its role (an Admin cannot touch an
 * invitation to Owner), nor any place it gives. @returns {Promise<{ id: string, role_id: string, group_ids: string[],
 *   access: object[]|null, expired: boolean }>}
 */
export async function lockOutranked(actor, q, orgId, id) {
  const { rows: [row] } = await q.query(`select id, role_id, group_ids, access, expires_at <= now() as expired from app.invitations
    where org_id = $1 and id = $2 and accepted_at is null and revoked_at is null for update`, [orgId, id]);
  if (!row) throw notFound();
  const role = await readRole(q, orgId, row.role_id);
  if (role) assertCanGive(actor, role.permissions);
  await assertMayTouch(actor, q, orgId, row.access);
  return row;
}

/** Withdraws the pending invitation of this address, if any (a new one replaces it). */
export async function replacePending(actor, q, orgId, email) {
  const { rows: [row] } = await q.query(`select id from app.invitations
    where org_id = $1 and email = $2::citext and accepted_at is null and revoked_at is null`, [orgId, email]);
  if (!row) return;
  await lockOutranked(actor, q, orgId, row.id);
  await q.query('update app.invitations set revoked_at = now() where id = $1', [row.id]);
}

/** @returns {Promise<string>} the new invitation's id */
export async function insertInvitation(q, { orgId, email, roleId, groupIds, access = null, tokenHash, invitedBy }) {
  const { rows: [row] } = await q.query(`insert into app.invitations
      (org_id, email, role_id, group_ids, token_hash, invited_by, expires_at, access)
    values ($1, $2, $3, $4::uuid[], $5, $6, now() + make_interval(days => $7), $8::jsonb) returning id`,
  [orgId, email, roleId, groupIds, tokenHash, invitedBy, INVITE_DAYS, access === null ? null : JSON.stringify(access)]);
  return row.id;
}

/** A new token and a new expiry for a pending invitation (the old link stops working). */
export async function renewToken(q, id, tokenHash) {
  await q.query(`update app.invitations set token_hash = $2, created_at = now(),
    expires_at = now() + make_interval(days => $3) where id = $1`, [id, tokenHash, INVITE_DAYS]);
}

/**
 * A live invitation by token, with what the public page shows (in a system transaction).
 * @returns {Promise<Record<string, any>|null>}
 */
export async function findLive(q, tokenHash, { lock = false } = {}) {
  const { rows: [row] } = await q.query(`select i.id, i.org_id, i.email::text as email, i.role_id, i.group_ids,
      i.access, i.invited_by, i.expires_at, o.name as org_name, r.name as role_name, r.key as role_key,
      coalesce((o.security->>'require2fa') = 'true', false) as require_mfa,
      (select u.display_name from app.users u where u.id = i.invited_by) as inviter_name,
      (select u.id from app.users u where u.email = i.email and u.status <> 'deleted') as account_id
    from app.invitations i join app.orgs o on o.id = i.org_id join app.roles r on r.id = i.role_id
    where i.token_hash = $1 and i.accepted_at is null and i.revoked_at is null and i.expires_at > now()
      and o.status = 'active' ${lock ? 'for update of i' : ''}`, [tokenHash]);
  return row ?? null;
}

/** The public page's view of a live invitation. */
export const toPublicView = (row) => Object.freeze({
  kind: row.kind === 'share' ? 'share' : 'invitation', // share: access to part of the org, without joining it
  org: Object.freeze({ id: row.org_id, name: row.org_name }),
  invitedBy: Object.freeze({ name: row.inviter_name ?? 'Someone' }),
  email: row.email,
  role: Object.freeze({ id: row.role_id, name: row.role_name }),
  expiresAt: iso(row.expires_at),
  // They see only what was chosen for them (the role gives nothing across the org).
  ...(row.role_key === PLACES_ONLY ? { placesOnly: true } : {}),
  accountExists: row.account_id !== null,
  requireMfa: row.require_mfa === true,
});

/**
 * Joins the org (the membership, then the invited groups that still exist) and spends the invitation.
 * ALREADY_MEMBER when they are a member already (nothing is spent).
 */
export async function joinOrg(q, inv, userId) {
  const joined = await q.query(`insert into app.memberships (org_id, user_id, role_id, status, invited_by)
    values ($1, $2, $3, 'active', $4) on conflict (org_id, user_id) do nothing`,
  [inv.org_id, userId, inv.role_id, inv.invited_by]);
  if (joined.rowCount !== 1) throw invitationError('ALREADY_MEMBER');
  await q.query(`insert into app.group_members (org_id, group_id, user_id)
    select $1, g.id, $3 from app.groups g where g.org_id = $1 and g.id = any($2::uuid[])`,
  [inv.org_id, inv.group_ids, userId]);
  await q.query('update app.invitations set accepted_at = now(), accepted_by = $2 where id = $1', [inv.id, userId]);
}

/** Whether the user has a confirmed authenticator app (TOTP). */
export async function hasTotp(q, userId) {
  const { rows } = await q.query(
    'select 1 from app.totp_credentials where user_id = $1 and confirmed_at is not null', [userId]);
  return rows.length > 0;
}
